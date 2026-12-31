/**
 * Mobile app (Flutter) — adapter API untuk teknisi/kolektor.
 * Auth: JWT sama seperti /api/auth/login (Bearer).
 */
const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const sqlite3 = require('sqlite3').verbose();
const { verifyToken, normalizePhone } = require('./auth');
const logger = require('../../config/logger');
const { getSetting, getLocalTimestamp } = require('../../config/settingsManager');
require('../../config/technicianFieldNotifications');
require('../../config/collectorFieldNotifications');
const {
    migrateInstallationJobsJobNumberUniqueAsync
} = require('../../utils/migrateInstallationJobsJobNumberUnique');

const dbPath = path.join(__dirname, '../../data/billing.db');
const db = new sqlite3.Database(dbPath);
db.run('PRAGMA busy_timeout = 8000');

/** Cache singkat notifikasi mobile — poll APK sering, kurangi tekanan SQLite/CPU. */
const NOTIF_CACHE_TTL_MS = 15000;
const _notifCache = new Map();
function getNotifCache(key) {
    const hit = _notifCache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.ts > NOTIF_CACHE_TTL_MS) {
        _notifCache.delete(key);
        return null;
    }
    return hit.payload;
}
function setNotifCache(key, payload) {
    _notifCache.set(key, { ts: Date.now(), payload });
    if (_notifCache.size > 500) {
        const oldest = _notifCache.keys().next().value;
        _notifCache.delete(oldest);
    }
}

function pingInstallProgress() {
    try {
        require('../../config/installationJobHelpers').notifyAdminInstallProgress();
    } catch (_) {}
}

function dbAllP(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
}

function dbGetP(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });
}

function dbRunP(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function onRun(err) {
            if (err) reject(err);
            else resolve({ lastID: this.lastID, changes: this.changes });
        });
    });
}

function ensureWarehouseTables() {
    const tableDdl = [
        `CREATE TABLE IF NOT EXISTS warehouse_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            unit TEXT DEFAULT '',
            low_stock_threshold INTEGER NOT NULL DEFAULT 5,
            is_active INTEGER NOT NULL DEFAULT 1,
            created_at DATETIME DEFAULT (datetime('now','localtime')),
            updated_at DATETIME DEFAULT (datetime('now','localtime'))
        )`,
        `CREATE TABLE IF NOT EXISTS warehouse_inbound_batches (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            item_id INTEGER NOT NULL,
            quantity INTEGER NOT NULL,
            reference TEXT,
            notes TEXT,
            created_at DATETIME DEFAULT (datetime('now','localtime'))
        )`,
        `CREATE TABLE IF NOT EXISTS warehouse_units (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            item_id INTEGER NOT NULL,
            inbound_batch_id INTEGER NOT NULL,
            public_code TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL DEFAULT 'in_stock' CHECK(status IN ('in_stock','out')),
            outbound_at DATETIME,
            outbound_recipient TEXT,
            outbound_notes TEXT,
            outbound_employee_id INTEGER,
            created_at DATETIME DEFAULT (datetime('now','localtime'))
        )`
    ];
    const indexDdl = [
        'CREATE INDEX IF NOT EXISTS idx_wh_units_code ON warehouse_units(public_code)',
        'CREATE INDEX IF NOT EXISTS idx_wh_units_item_status ON warehouse_units(item_id, status)',
        'CREATE INDEX IF NOT EXISTS idx_wh_units_batch ON warehouse_units(inbound_batch_id)',
        'CREATE INDEX IF NOT EXISTS idx_wh_batches_item ON warehouse_inbound_batches(item_id)',
        'CREATE INDEX IF NOT EXISTS idx_wh_batches_created ON warehouse_inbound_batches(created_at)'
    ];
    db.serialize(() => {
        for (const sql of tableDdl) {
            db.run(sql, (err) => {
                if (err) logger.warn('[mobile-adapter] warehouse table:', err.message);
            });
        }
        db.run('ALTER TABLE warehouse_units ADD COLUMN outbound_recipient TEXT', (err) => {
            if (err && !/duplicate column/i.test(String(err.message))) {
                logger.warn('[mobile-adapter] warehouse outbound_recipient:', err.message);
            }
        });
        db.run('ALTER TABLE warehouse_units ADD COLUMN outbound_employee_id INTEGER', (err) => {
            if (err && !/duplicate column/i.test(String(err.message))) {
                logger.warn('[mobile-adapter] warehouse outbound_employee_id:', err.message);
            }
        });
        for (const sql of indexDdl) {
            db.run(sql, (err) => {
                if (err) logger.warn('[mobile-adapter] warehouse index:', err.message);
            });
        }
    });
}
ensureWarehouseTables();

/** Tabel tugas teknisi (PSB + gangguan) — DB fresh sering belum punya karena hanya ada di script terpisah. */
function ensureFieldOpsTables() {
    const tableDdl = [
        `CREATE TABLE IF NOT EXISTS installation_jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            job_number VARCHAR(50) NOT NULL,
            customer_name VARCHAR(255) NOT NULL,
            customer_phone VARCHAR(20),
            customer_address TEXT,
            customer_id INTEGER,
            package_id INTEGER,
            installation_date DATE,
            installation_time VARCHAR(20),
            assigned_technician_id INTEGER,
            status VARCHAR(50) DEFAULT 'scheduled',
            priority VARCHAR(20) DEFAULT 'normal',
            notes TEXT,
            equipment_needed TEXT,
            estimated_duration INTEGER DEFAULT 120,
            created_by_admin_id INTEGER,
            completed_at DATETIME,
            completion_notes TEXT,
            customer_latitude DECIMAL(10, 8),
            customer_longitude DECIMAL(11, 8),
            assigned_at DATETIME,
            work_started_at DATETIME,
            work_duration_seconds INTEGER,
            tech_completion_latitude REAL,
            tech_completion_longitude REAL,
            install_cable_length_m REAL,
            install_ont_sticker_photo_path TEXT,
            tenant_id INTEGER NOT NULL DEFAULT 1,
            created_at DATETIME DEFAULT (datetime('now','localtime')),
            updated_at DATETIME DEFAULT (datetime('now','localtime')),
            UNIQUE(tenant_id, job_number),
            FOREIGN KEY (package_id) REFERENCES packages(id),
            FOREIGN KEY (assigned_technician_id) REFERENCES technicians(id)
        )`,
        `CREATE TABLE IF NOT EXISTS installation_job_status_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            job_id INTEGER NOT NULL,
            old_status VARCHAR(50),
            new_status VARCHAR(50) NOT NULL,
            changed_by_type VARCHAR(20) NOT NULL,
            changed_by_id INTEGER NOT NULL,
            notes TEXT,
            created_at DATETIME DEFAULT (datetime('now','localtime')),
            FOREIGN KEY (job_id) REFERENCES installation_jobs(id)
        )`,
        `CREATE TABLE IF NOT EXISTS trouble_reports (
            id TEXT PRIMARY KEY,
            status TEXT DEFAULT 'open',
            created_at DATETIME DEFAULT (datetime('now','localtime')),
            updated_at DATETIME DEFAULT (datetime('now','localtime')),
            name TEXT,
            phone TEXT,
            location TEXT,
            category TEXT,
            description TEXT,
            assigned_technician_id INTEGER,
            priority TEXT DEFAULT 'Normal',
            notes TEXT,
            customer_id INTEGER,
            work_started_at DATETIME,
            work_duration_seconds INTEGER
        )`
    ];
    const indexDdl = [
        'CREATE INDEX IF NOT EXISTS idx_installation_jobs_status ON installation_jobs(status)',
        'CREATE INDEX IF NOT EXISTS idx_installation_jobs_technician ON installation_jobs(assigned_technician_id)',
        'CREATE INDEX IF NOT EXISTS idx_trouble_reports_technician ON trouble_reports(assigned_technician_id)',
        'CREATE INDEX IF NOT EXISTS idx_trouble_reports_status ON trouble_reports(status)'
    ];
    db.serialize(() => {
        for (const sql of tableDdl) {
            db.run(sql, (err) => {
                if (err) logger.warn('[mobile-adapter] ensureFieldOpsTables table:', err.message);
            });
        }
        for (const sql of indexDdl) {
            db.run(sql, (err) => {
                if (err) logger.warn('[mobile-adapter] ensureFieldOpsTables index:', err.message);
            });
        }
        db.run(
            `ALTER TABLE installation_jobs ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1`,
            (err) => {
                if (err && !/duplicate column/i.test(String(err.message))) {
                    logger.warn('[mobile-adapter] installation_jobs tenant_id:', err.message);
                }
                migrateInstallationJobsJobNumberUniqueAsync(db);
            }
        );
    });
}
ensureFieldOpsTables();

const MIKROTIK_NETWORK_MAP_TIMEOUT_MS = 12000;

function withTimeout(promise, ms, label) {
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            setTimeout(() => reject(new Error(`${label} timeout (${ms}ms)`)), ms);
        })
    ]);
}

const CableNetworkUtils = require('../../utils/cableNetworkUtils');
const billingManager = require('../../config/billing');
const { getTenant, getTenantId, hasTenantContext } = require('../../config/platform/tenantContext');
const tenantStore = require('../../config/platform/tenantStore');
const { submitCollectorPayment, collectorPaymentMulter, collectorPaymentMulterSingle } = require('../../utils/collectorPaymentSubmit');
const { createAreaManagerFieldRouter } = require('./mobileAreaManager');

db.run('ALTER TABLE customers ADD COLUMN customer_id TEXT', (err) => {
    if (err && !/duplicate column/i.test(String(err.message))) {
        logger.warn('[mobile-adapter] customers.customer_id:', err.message);
    }
});
db.run(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_customer_id ON customers(customer_id)',
    (err) => {
        if (err) logger.warn('[mobile-adapter] idx_customers_customer_id:', err.message);
    }
);

function requireCollector(req, res, next) {
    if (!req.user || String(req.user.role) !== 'collector') {
        return res.status(403).json({ success: false, message: 'Hanya kolektor' });
    }
    next();
}

function parseCollectorId(req) {
    const u = req.user || {};
    const raw =
        u.id != null && u.id !== ''
            ? u.id
            : u.sub != null && u.sub !== ''
                ? u.sub
                : u.user_id != null && u.user_id !== ''
                    ? u.user_id
                    : u.userId;
    const id = parseInt(String(raw), 10);
    return Number.isFinite(id) && id > 0 ? id : null;
}

/** ID numerik teknisi dari JWT (id / sub / user_id) — hindari NaN bila token pakai string non-angka. */
function parseTechnicianId(req) {
    return parseCollectorId(req);
}

/**
 * Tenant aktif untuk query mobile (capture sync sebelum sqlite callback / Promise).
 * Prefer ALS → req.tenantId → JWT tenantId.
 */
function resolveReqTenantId(req) {
    if (hasTenantContext()) {
        const tid = getTenantId();
        if (tid != null && Number.isFinite(Number(tid))) return Number(tid);
    }
    if (req && req.tenantId != null && Number.isFinite(Number(req.tenantId))) {
        return Number(req.tenantId);
    }
    const jwtTid = req && req.user && req.user.tenantId;
    if (jwtTid != null && Number.isFinite(Number(jwtTid))) return Number(jwtTid);
    return null;
}

/** Klausa AND tenant_id untuk alias tabel (mis. 'ij', 'o', '' ). */
function sqlTenantAnd(alias, tenantId) {
    if (tenantId == null) return { sql: '', params: [] };
    const col = alias ? `${alias}.tenant_id` : 'tenant_id';
    return { sql: ` AND ${col} = ?`, params: [tenantId] };
}

/** SQLite3 kadang mengembalikan BIGINT; JSON.stringify gagal → klien Flutter error. */
function sqliteJsonSafeRow(row) {
    if (!row || typeof row !== 'object') return row;
    const out = {};
    for (const [k, v] of Object.entries(row)) {
        out[k] = typeof v === 'bigint' ? Number(v) : v;
    }
    return out;
}

function resolveCustomerAreaLabel(c) {
    if (!c) return '';
    const direct = c.area != null ? String(c.area).trim() : '';
    if (direct) return direct;
    const joined = c.nama_area != null ? String(c.nama_area).trim() : '';
    if (joined) return joined;
    return '';
}

/** Baris pelanggan untuk pencarian tag lokasi (teknisi / field ops). */
function customerRowHasLocationTag(row) {
    const safe = row || {};
    const lat =
        safe.latitude != null && safe.latitude !== '' ? parseFloat(safe.latitude) : NaN;
    const lng =
        safe.longitude != null && safe.longitude !== '' ? parseFloat(safe.longitude) : NaN;
    return Number.isFinite(lat) && Number.isFinite(lng);
}

function mapTagSearchCustomerRow(r) {
    const safe = sqliteJsonSafeRow(r || {});
    const latitude =
        safe.latitude != null && safe.latitude !== '' && !Number.isNaN(Number(safe.latitude))
            ? parseFloat(safe.latitude)
            : null;
    const longitude =
        safe.longitude != null && safe.longitude !== '' && !Number.isNaN(Number(safe.longitude))
            ? parseFloat(safe.longitude)
            : null;
    return {
        id: safe.id,
        package_id:
            safe.package_id != null && safe.package_id !== '' && !Number.isNaN(Number(safe.package_id))
                ? Number(safe.package_id)
                : null,
        package_name: safe.package_name || '',
        customer_id:
            safe.customer_id != null && String(safe.customer_id).trim() !== ''
                ? String(safe.customer_id)
                : null,
        name: safe.name || '',
        phone: safe.phone || '',
        email: safe.email || '',
        status: safe.status,
        address: safe.address || '',
        area: resolveCustomerAreaLabel(safe),
        area_id:
            safe.area_id != null && safe.area_id !== '' && !Number.isNaN(Number(safe.area_id))
                ? Number(safe.area_id)
                : null,
        latitude,
        longitude
    };
}

/** Isi nama area dari tabel master `areas` bila kolom teks pelanggan kosong. */
function attachAreaNamesFromMaster(customers, cb, tenantId = null) {
    const list = Array.isArray(customers) ? customers.map((c) => ({ ...c })) : [];
    const ids = [
        ...new Set(
            list
                .map((c) => {
                    if (resolveCustomerAreaLabel(c)) return null;
                    const aid = c.area_id != null ? Number(c.area_id) : NaN;
                    return Number.isFinite(aid) && aid > 0 ? aid : null;
                })
                .filter(Boolean)
        )
    ];
    if (!ids.length) {
        return cb(null, list);
    }
    const placeholders = ids.map(() => '?').join(',');
    const tid = tenantId != null && Number.isFinite(Number(tenantId)) ? Number(tenantId) : null;
    const tenantSql = tid != null ? ' AND tenant_id = ?' : '';
    const params = tid != null ? [...ids, tid] : ids;
    db.all(
        `SELECT id, nama_area FROM areas WHERE id IN (${placeholders})${tenantSql}`,
        params,
        (err, rows) => {
            if (err) return cb(err);
            const byId = new Map(
                (rows || []).map((r) => [Number(r.id), String(r.nama_area || '').trim()])
            );
            for (const c of list) {
                const existing = resolveCustomerAreaLabel(c);
                if (existing) {
                    c.area = existing;
                    continue;
                }
                const aid = c.area_id != null ? Number(c.area_id) : NaN;
                c.area = Number.isFinite(aid) ? byId.get(aid) || '' : '';
            }
            cb(null, list);
        }
    );
}

function collectorCustomerIsIsolir(c) {
    const { classifyBucket } = require('../../config/customerStatus');
    return classifyBucket(c && c.status) === 'isolir';
}

function collectorCustomerIsInactive(c) {
    const { classifyBucket } = require('../../config/customerStatus');
    return classifyBucket(c && c.status) === 'inactive';
}

/**
 * Belum bayar (kolektor): punya tagihan unpaid/overdue di periode.
 * Exclude: isolir, nonaktif, pelanggan baru — tidak ditagih lagi via notif/daftar.
 */
function matchesAdminBelumLunasFromPaymentStatus(c) {
    if (collectorCustomerIsInactive(c)) return false;
    if (collectorCustomerIsIsolir(c)) return false;
    if (matchesCollectorPelangganBaru(c)) return false;
    const ps = c.payment_status || '';
    return ps === 'unpaid' || ps === 'overdue';
}

/** Sama dengan filter "Lunas" di admin: tidak ada unpaid & pernah paid (direfleksikan di CASE SQL sebagai 'paid'). */
function matchesAdminLunasFromPaymentStatus(c) {
    if (collectorCustomerIsInactive(c)) return false;
    return (c.payment_status || '') === 'paid';
}

/**
 * Pelanggan baru: belum pernah punya tagihan (lifetime no_invoice).
 * Nonaktif dikecualikan. Badge "Baru" tetap tampil meski belum ada invoice.
 */
function matchesCollectorPelangganBaru(c) {
    if (collectorCustomerIsInactive(c)) return false;
    // Isolir tetap di tab Isolir, meski belum pernah punya tagihan.
    if (collectorCustomerIsIsolir(c)) return false;
    const life = c.lifetime_payment_status || c.payment_status || '';
    return life === 'no_invoice';
}

/** Join date jatuh di bulan kalender berjalan (sesuai filter "baru" admin / pelanggan baru bulan ini). */
function joinDateThisCalendarMonth(c) {
    if (!c.join_date) return false;
    const jd = String(c.join_date).slice(0, 10);
    const now = new Date();
    const y = now.getFullYear();
    const mo = now.getMonth();
    const pad = (n) => String(n).padStart(2, '0');
    const startStr = `${y}-${pad(mo + 1)}-01`;
    const lastD = new Date(y, mo + 1, 0).getDate();
    const endStr = `${y}-${pad(mo + 1)}-${pad(lastD)}`;
    return jd >= startStr && jd <= endStr;
}

/**
 * Pelanggan aktif (kolektor): bukan nonaktif dan bukan baru —
 * yaitu yang sudah/ pernah punya tagihan (atau isolir dengan riwayat tagihan).
 */
function matchesCollectorPelangganAktif(c) {
    if (collectorCustomerIsInactive(c)) return false;
    if (matchesCollectorPelangganBaru(c)) return false;
    return true;
}

/**
 * Tab Isolir = masih isolir sekarang, tercatat di ledger periode yang dilihat.
 * Keluar dari Isolir jika:
 * - sudah bayar / aktif lagi → pindah ke Lunas
 * - sudah Nonaktif → hanya di tab Nonaktif
 * Ledger rekap tetap disimpan; yang berubah hanya siapa yang tampil di tab.
 */
function matchesCollectorIsolirTab(c, isolirIds, nonaktifIds) {
    const id = Number(c && c.id);
    if (!Number.isFinite(id)) return false;
    if (collectorCustomerIsInactive(c)) return false;
    if (nonaktifIds instanceof Set && nonaktifIds.has(id)) return false;
    // Sudah aktif lagi (biasanya setelah lunas) → bukan Isolir.
    if (!collectorCustomerIsIsolir(c)) return false;
    const pay = String((c && c.payment_status) || '');
    const life = String((c && c.lifetime_payment_status) || pay);
    // Sudah lunas semua tagihan → pindah ke tab Lunas, jangan ditahan di Isolir.
    if (life === 'paid' && pay !== 'unpaid' && pay !== 'overdue') return false;
    if (isolirIds instanceof Set) return isolirIds.has(id);
    return true;
}

/**
 * Filter daftar kolektor: pool = area + assignment kolektor (getCollectorCustomers).
 * Semua = seluruh pelanggan di pool (seperti admin /customers, dibatasi area tim).
 * unpaid = Belum bayar (punya tagihan unpaid, exclude nonaktif & baru);
 * paid = Lunas; baru = no_invoice; total = aktif + nonaktif + baru.
 *
 * opts.isolirIds / opts.nonaktifIds: Set dari ledger bulanan/tahunan (opsional).
 * Isolir = masih isolir di ledger bulan yang dilihat (bukan yang sudah lunas/aktif atau Nonaktif).
 * Nonaktif = akumulasi tahun (ledger rolled + status inactive).
 */
function filterCollectorCustomersForMobile(allMappedCustomers, statusFilter, q, areaFilter, opts = {}) {
    const validFilters = new Set([
        'paid',
        'unpaid',
        'overdue',
        'no_invoice',
        'isolir',
        'baru',
        'nonaktif',
        'inactive',
        'aktif',
        'total'
    ]);
    const sf = (statusFilter || '').toString().toLowerCase();
    const qLower = (q || '').toString().trim().toLowerCase();
    const areaLow = (areaFilter || '').toString().trim().toLowerCase();
    let customers = allMappedCustomers || [];
    const isolirIds = opts.isolirIds instanceof Set ? opts.isolirIds : null;
    const nonaktifIds = opts.nonaktifIds instanceof Set ? opts.nonaktifIds : null;

    if (sf === 'isolir') {
        customers = customers.filter((c) =>
            matchesCollectorIsolirTab(c, isolirIds, nonaktifIds)
        );
    } else if (sf === 'nonaktif' || sf === 'inactive') {
        if (nonaktifIds) {
            customers = customers.filter(
                (c) => nonaktifIds.has(Number(c.id)) || collectorCustomerIsInactive(c)
            );
        } else {
            customers = customers.filter((c) => collectorCustomerIsInactive(c));
        }
    } else if (sf === 'baru') {
        customers = customers.filter((c) => matchesCollectorPelangganBaru(c));
    } else if (sf === 'aktif') {
        customers = customers.filter((c) => matchesCollectorPelangganAktif(c));
    } else if (sf === 'total') {
        // Total = aktif + nonaktif + baru (seluruh pool kolektor)
        customers = customers.filter(
            (c) =>
                matchesCollectorPelangganAktif(c) ||
                matchesCollectorPelangganBaru(c) ||
                collectorCustomerIsInactive(c)
        );
    } else if (sf === 'unpaid') {
        customers = customers.filter((c) => matchesAdminBelumLunasFromPaymentStatus(c));
    } else if (sf === 'paid') {
        customers = customers.filter((c) => matchesAdminLunasFromPaymentStatus(c));
    } else if (validFilters.has(sf) && sf !== '') {
        customers = customers.filter(
            (c) => !collectorCustomerIsInactive(c) && (c.payment_status || '') === sf
        );
    }
    // sf === '' (Semua): tidak filter status / pembayaran

    if (qLower) {
        customers = customers.filter((c) => billingManager.customerRowMatchesKeyword(c, q));
    }

    if (areaLow) {
        customers = customers.filter((c) => {
            const t = (c.area || '').toString().trim().toLowerCase();
            if (t && t === areaLow) return true;
            const aid = c.area_id != null ? Number(c.area_id) : NaN;
            const wantId = Number(areaFilter);
            if (Number.isFinite(wantId) && Number.isFinite(aid) && aid === wantId) return true;
            return false;
        });
    }
    return customers;
}

/** Normalisasi query month/year kolektor (dukung month=all / 0 = satu tahun). */
function parseCollectorPeriodQuery(req) {
    const rawMonth = req.query.month != null && req.query.month !== '' ? String(req.query.month) : null;
    const rawYear = req.query.year != null && req.query.year !== '' ? String(req.query.year) : null;
    if (!rawMonth && !rawYear) {
        return { month: null, year: null };
    }
    const year = rawYear || String(new Date().getFullYear());
    if (rawMonth === 'all' || rawMonth === '0') {
        return { month: 'all', year };
    }
    const m = parseInt(rawMonth, 10);
    if (Number.isFinite(m) && m >= 1 && m <= 12) {
        return { month: String(m), year };
    }
    return { month: null, year };
}

/** Angka aman untuk JSON (hindari BigInt / nilai aneh dari SQLite). */
function toFiniteNumber(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

/** Statistik dashboard kolektor — hanya angka, aman untuk res.json. */
function sanitizeCollectorDashboardStats(stats) {
    if (!stats || typeof stats !== 'object') {
        return {
            tagihan: { count: 0, total: 0 },
            tagihanLunas: { count: 0, total: 0 },
            lunas: { count: 0, total: 0 },
            belumLunas: { count: 0, total: 0 },
            hariIni: { count: 0, total: 0 },
            setoran: { sudah_setor: 0, belum_setor: 0 }
        };
    }
    const pair = (k) => ({
        count: toFiniteNumber(stats[k] && stats[k].count),
        total: toFiniteNumber(stats[k] && stats[k].total)
    });
    return {
        tagihan: pair('tagihan'),
        tagihanLunas: pair('tagihanLunas'),
        lunas: pair('lunas'),
        belumLunas: pair('belumLunas'),
        hariIni: pair('hariIni'),
        setoran: {
            sudah_setor: toFiniteNumber(stats.setoran && stats.setoran.sudah_setor),
            belum_setor: toFiniteNumber(stats.setoran && stats.setoran.belum_setor)
        }
    };
}

/** Baris kolektor untuk API publik (tanpa password). */
function sanitizeCollectorRow(row) {
    if (!row || typeof row !== 'object') return null;
    const out = { ...row };
    if (out.password !== undefined) delete out.password;
    if (out.password_hash !== undefined) delete out.password_hash;
    return out;
}

/** Satu baris pembayaran kolektor — BigInt → number. */
function sanitizeCollectorPaymentRow(p) {
    if (!p || typeof p !== 'object') return p;
    const out = {};
    for (const k of Object.keys(p)) {
        let v = p[k];
        if (typeof v === 'bigint') v = Number(v);
        out[k] = v;
    }
    return out;
}

// Kolom untuk timer tugas perbaikan (idempotent)
db.run(
    'ALTER TABLE trouble_reports ADD COLUMN work_started_at DATETIME',
    (err) => {
        if (err && !/duplicate column/i.test(String(err.message))) {
            logger.warn('[mobile-adapter] trouble_reports.work_started_at:', err.message);
        }
    }
);
db.run(
    'ALTER TABLE trouble_reports ADD COLUMN work_duration_seconds INTEGER',
    (err) => {
        if (err && !/duplicate column/i.test(String(err.message))) {
            logger.warn('[mobile-adapter] trouble_reports.work_duration_seconds:', err.message);
        }
    }
);
db.run('ALTER TABLE trouble_reports ADD COLUMN customer_id INTEGER', (err) => {
    if (err && !/duplicate column/i.test(String(err.message))) {
        logger.warn('[mobile-adapter] trouble_reports.customer_id:', err.message);
    }
    // Backfill hanya saat kolom baru ditambahkan. Jangan UPDATE seluruh tabel tiap proses
    // nyala — query ini mengunci billing.db dan bikin simpan tiket SQLITE_BUSY.
    if (!err) {
        db.run(
            `UPDATE trouble_reports SET customer_id = (
                SELECT c.id FROM customers c
                WHERE LOWER(TRIM(c.name)) = LOWER(TRIM(trouble_reports.name))
                  AND LENGTH(TRIM(trouble_reports.name)) >= 3
                ORDER BY c.id DESC LIMIT 1
            )
            WHERE (customer_id IS NULL OR customer_id = 0)
              AND name IS NOT NULL AND TRIM(name) != ''`,
            (e2) => {
                if (e2 && !/no such column/i.test(String(e2.message))) {
                    logger.warn('[mobile-adapter] trouble_reports customer_id backfill (name):', e2.message);
                }
            }
        );
    }
});

// Kolom teknis penyelesaian tiket (idempotent) — dipakai updateTroubleReportStatus
[
    'ALTER TABLE trouble_reports ADD COLUMN odp TEXT',
    'ALTER TABLE trouble_reports ADD COLUMN sn TEXT',
    'ALTER TABLE trouble_reports ADD COLUMN signal_level TEXT',
].forEach((sql) => {
    db.run(sql, (err) => {
        if (err && !/duplicate column/i.test(String(err.message))) {
            logger.warn('[mobile-adapter] trouble_reports tech cols:', err.message);
        }
    });
});

const installJobAlterSql = [
    'ALTER TABLE installation_jobs ADD COLUMN customer_id INTEGER',
    'ALTER TABLE installation_jobs ADD COLUMN work_started_at DATETIME',
    'ALTER TABLE installation_jobs ADD COLUMN work_duration_seconds INTEGER',
    'ALTER TABLE installation_jobs ADD COLUMN tech_completion_latitude REAL',
    'ALTER TABLE installation_jobs ADD COLUMN tech_completion_longitude REAL',
    'ALTER TABLE installation_jobs ADD COLUMN install_cable_length_m REAL',
    'ALTER TABLE installation_jobs ADD COLUMN install_ont_sticker_photo_path TEXT'
];
for (const sql of installJobAlterSql) {
    db.run(sql, (err) => {
        if (err && !/duplicate column/i.test(String(err.message))) {
            logger.warn('[mobile-adapter] installation_jobs schema:', err.message);
        }
    });
}

/** Durasi dari app mobile (detik), dibatasi agar masuk akal */
function clampWorkDurationSeconds(raw) {
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 0) return null;
    const maxSec = 168 * 3600; // 7 hari
    return Math.min(n, maxSec);
}

/** Teks penanganan tanpa baris header `[...]` dan lampiran foto / panjang kabel. */
function cleanCompletionText(text) {
    return String(text || '')
        .split('\n')
        .filter((line) => {
            const t = line.trim();
            return t && !/^\[.*\]$/.test(t) && !t.startsWith('\u{1F4F7}') && !t.startsWith('\u{1F4CF}');
        })
        .join('\n')
        .trim();
}

/** Penyelesaian PSB dari blok `[Selesai ...]` terakhir di `installation_jobs.notes`. */
function extractInstallCompletionNote(row) {
    const notes = String(row.notes || '');
    const idx = notes.lastIndexOf('[Selesai');
    if (idx >= 0) {
        const text = cleanCompletionText(notes.slice(idx));
        if (text) return text;
    }
    return cleanCompletionText(row.completion_notes) || null;
}

/** Penyelesaian tiket dari entri `notes` (JSON) terakhir berstatus resolved/closed. */
function extractTroubleCompletion(row) {
    let entries = [];
    try {
        const parsed = JSON.parse(row.notes || '[]');
        if (Array.isArray(parsed)) entries = parsed;
    } catch (_) {
        return { note: null, at: null };
    }
    for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i] || {};
        const st = String(e.status || '').toLowerCase();
        const content = String(e.content || '');
        if (st === 'resolved' || st === 'closed' || content.startsWith('[Penyelesaian')) {
            const note = cleanCompletionText(content);
            if (note) return { note, at: e.timestamp || null };
        }
    }
    return { note: null, at: null };
}

function parseCompletionLatLng(body) {
    if (!body || typeof body !== 'object') return { lat: null, lng: null };
    const lat = parseFloat(
        body.completion_latitude ?? body.latitude ?? body.tag_latitude ?? body.tag_lat
    );
    const lng = parseFloat(
        body.completion_longitude ?? body.longitude ?? body.tag_longitude ?? body.tag_lng
    );
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { lat: null, lng: null };
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return { lat: null, lng: null };
    return { lat, lng };
}

/**
 * Job instalasi yang boleh dilihat/diubah teknisi: ditugaskan kepadanya atau belum ada teknisi (pool umum).
 * Param query: [techId, String(techId)] — sama pola dengan tiket gangguan tanpa penugasan.
 */
function sqlInstallationJobAccessibleByTech(alias = 'ij') {
    const a = alias;
    return `(
        ${a}.assigned_technician_id = ?
        OR CAST(${a}.assigned_technician_id AS TEXT) = ?
        OR IFNULL(TRIM(CAST(${a}.assigned_technician_id AS TEXT)), '') IN ('', '0')
    )`;
}

/** Samakan normalisasi nomor dengan query daftar tugas INSTALL */
function resolveCustomerIdFromInstallationJob(jobRow) {
    return new Promise((resolve) => {
        if (!jobRow) {
            resolve(null);
            return;
        }
        const fromCol = jobRow.customer_id != null ? parseInt(jobRow.customer_id, 10) : NaN;
        if (Number.isFinite(fromCol) && fromCol > 0) {
            resolve(fromCol);
            return;
        }
        const rawPhone = (jobRow.customer_phone || '').trim();
        if (!rawPhone) {
            resolve(null);
            return;
        }
        db.get(
            `SELECT id FROM customers
             WHERE REPLACE(REPLACE(REPLACE(LOWER(TRIM(phone)), ' ', ''), '-', ''), '+', '') =
                   REPLACE(REPLACE(REPLACE(LOWER(TRIM(?)), ' ', ''), '-', ''), '+', '')
             ORDER BY id DESC LIMIT 1`,
            [rawPhone],
            (err, row) => {
                if (err) {
                    logger.warn('[mobile-adapter] resolve customer_id job PSB:', err.message);
                    resolve(null);
                    return;
                }
                resolve(row && row.id != null ? parseInt(row.id, 10) : null);
            }
        );
    });
}

function updateCustomerTagLocation(customerId, lat, lng) {
    return new Promise((resolve) => {
        if (!customerId || !Number.isFinite(lat) || !Number.isFinite(lng)) {
            resolve();
            return;
        }
        db.run(
            'UPDATE customers SET latitude = ?, longitude = ? WHERE id = ?',
            [lat, lng, customerId],
            (ce) => {
                if (ce) {
                    logger.warn('[mobile-adapter] update pelanggan tag lokasi:', ce.message);
                }
                resolve();
            }
        );
    });
}

function backfillInstallationJobCustomerId(jobId, customerId) {
    return new Promise((resolve) => {
        if (!jobId || !customerId) {
            resolve();
            return;
        }
        db.run(
            `UPDATE installation_jobs SET customer_id = ?
             WHERE id = ? AND (customer_id IS NULL OR customer_id = 0)`,
            [customerId, jobId],
            () => resolve()
        );
    });
}

const {
    resolveEmployeePhotoPath,
    buildPhotoUrl,
    saveTechnicianProfilePhotoFromBase64,
    saveCollectorProfilePhotoFromBase64,
    unlinkPhotoIfExists,
    pickTechnicianPhotoPath,
} = require('../../utils/technicianEmployeePhoto');

function ensureCollectorsPhotoColumn(cb) {
    db.all('PRAGMA table_info(collectors)', [], (err, cols) => {
        if (err || !Array.isArray(cols)) return cb(err || new Error('schema collectors gagal'));
        const names = new Set(cols.map((c) => String(c.name || '').toLowerCase()));
        if (names.has('photo_path')) return cb(null, 'photo_path');
        if (names.has('foto_path')) return cb(null, 'foto_path');
        db.run('ALTER TABLE collectors ADD COLUMN photo_path TEXT', (alterErr) => {
            if (alterErr) return cb(alterErr);
            cb(null, 'photo_path');
        });
    });
}

/** Tanpa auth — untuk cek deploy / reverse proxy (GET …/health) */
router.get('/health', (req, res) => {
    res.json({ success: true, service: 'mobile-adapter', time: new Date().toISOString() });
});

router.get('/app-info', verifyToken, allowFieldOps, async (req, res) => {
    try {
        const ctxTenant = getTenant();
        const tenant = ctxTenant || await tenantStore.getTenantById(getTenantId());
        const tenantName = tenant?.subdomain || tenant?.slug || 'default';
        res.json({
            success: true,
            data: {
                tenant_name: tenantName,
                tenant_display_name: tenant?.name || tenantName,
                logo_filename: getSetting('logo_filename', 'logo.png'),
                company_slogan: getSetting('company_slogan', ''),
                main_interface: getSetting('main_interface', 'SFP+1'),
                server_time: getLocalTimestamp()
            }
        });
    } catch (err) {
        logger.warn('[mobile-adapter] app-info:', err.message || err);
        res.json({
            success: true,
            data: {
                tenant_name: 'default',
                tenant_display_name: 'Default Tenant',
                logo_filename: getSetting('logo_filename', 'logo.png'),
                company_slogan: getSetting('company_slogan', ''),
                main_interface: getSetting('main_interface', 'SFP+1'),
                server_time: getLocalTimestamp()
            }
        });
    }
});

/**
 * Pembaruan aplikasi Flutter (tanpa JWT).
 * Hanya rilis yang build-nya sudah sukses dan APK-nya ada yang boleh diiklankan.
 * Saat build berjalan atau gagal, aplikasi tetap melihat versi sukses terakhir.
 */
router.get('/app-update/manifest', (req, res) => {
    const empty = () =>
        res.json({
            success: true,
            source: 'none',
            data: {
                configured: false,
                version: null,
                build_number: null,
                apk_url: null,
                release_notes: null
            }
        });

    let published = null;
    try {
        const mobileAndroidBuild = require('../../utils/mobileAndroidBuild');
        published = mobileAndroidBuild.readClientUpdateManifest();
    } catch (e) {
        logger.warn('[mobile-adapter] app-update manifest:', e.message);
    }

    if (!published || !published.version || !published.apk_url) {
        return empty();
    }

    res.json({
        success: true,
        source: 'server',
        data: {
            configured: true,
            version: published.version,
            build_number: published.build_number,
            apk_url: published.apk_url,
            release_notes: published.release_notes || 'Pembaruan aplikasi mobile.',
            force_update: !!published.force_update
        }
    });
});

function isAdminLike(role) {
    return role === 'admin' || role === 'area_manager';
}

function allowFieldOps(req, res, next) {
    const role = req.user && req.user.role;
    if (!['technician', 'collector', 'admin', 'area_manager'].includes(role)) {
        return res.status(403).json({ success: false, message: 'Akses ditolak' });
    }
    next();
}

function requireTechnician(req, res, next) {
    const role = req.user && req.user.role;
    if (role !== 'technician' && !isAdminLike(role)) {
        return res.status(403).json({ success: false, message: 'Hanya teknisi' });
    }
    next();
}

function requireAdmin(req, res, next) {
    const role = req.user && req.user.role;
    if (!isAdminLike(role)) {
        return res.status(403).json({ success: false, message: 'Hanya admin' });
    }
    next();
}

function denyAreaManager(req, res, next) {
    if (req.user && req.user.role === 'area_manager') {
        return res.status(403).json({ success: false, message: 'Manager Area hanya dapat melihat data ini' });
    }
    next();
}

/** area_ids dari JWT Manager Area (kosong = bukan area manager / full admin). */
function getMobileAreaManagerAreaIds(req) {
    if (!req.user || req.user.role !== 'area_manager') return null;
    const raw = req.user.area_ids || req.user.areaIds || [];
    if (!Array.isArray(raw)) return [];
    return raw.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0);
}

async function assertMobileAreaManagerCustomer(req, customerId) {
    const areaIds = getMobileAreaManagerAreaIds(req);
    if (areaIds === null) return true;
    const tenantId = req.user?.tenantId || req.tenantId || null;
    return billingManager.isCustomerInAreaManagerAreas(customerId, areaIds, tenantId);
}

async function requireAreaManagerCustomerParam(req, res, next) {
    if (getMobileAreaManagerAreaIds(req) === null) return next();
    try {
        if (await assertMobileAreaManagerCustomer(req, req.params.customerId)) return next();
    } catch (error) {
        logger.error('[mobile-adapter] area manager customer check', error);
    }
    return res.status(403).json({ success: false, message: 'Pelanggan di luar wilayah Anda' });
}

/**
 * Klausa SQL tanpa placeholder untuk membatasi pelanggan ke area Manager Area.
 * Aman di-inline karena area_ids sudah disaring menjadi integer positif.
 */
function sqlAreaManagerCustomerScope(alias, areaIds) {
    const { clause, params } = billingManager._sqlCustomerInAreaIds(alias, areaIds);
    let i = 0;
    return clause.replace(/\?/g, () => String(Number(params[i++])));
}

function applyMobileAreaManagerCustomerFilter(req, filters = {}) {
    const areaIds = getMobileAreaManagerAreaIds(req);
    if (areaIds !== null) {
        filters.area_ids = areaIds;
    }
    return filters;
}

function isAreaManagerReq(req) {
    return !!(req.user && req.user.role === 'area_manager');
}

/** ID Manager Area bukan ID teknisi — jangan sampai membaca/mengubah baris technicians milik orang lain. */
function denyAreaManagerTechnicianProfile(req, res, next) {
    if (isAreaManagerReq(req)) {
        return res.status(403).json({ success: false, message: 'Profil teknisi tidak tersedia untuk Manager Area' });
    }
    next();
}

/** Label pelaku untuk catatan tugas: "Manager Area <nama>" atau "app teknisi". */
function fieldActorLabel(req) {
    if (!isAreaManagerReq(req)) return 'app teknisi';
    return `Manager Area ${String(req.user.name || req.user.username || '').trim()}`.trim();
}

const areaManagerField = createAreaManagerFieldRouter({
    db,
    getAreaIds: getMobileAreaManagerAreaIds,
    sqlCustomerScope: sqlAreaManagerCustomerScope,
    sqlTroubleTicketCustomerMatch,
    resolveReqTenantId
});
router.use('/area-manager', areaManagerField.router);

function mobileFinancePeriod(query = {}) {
    const now = new Date();
    const year = Math.max(2000, parseInt(query.year, 10) || now.getFullYear());
    const allYear = String(query.month || '').toLowerCase() === 'all';
    const month = allYear ? 'all' : Math.min(12, Math.max(1, parseInt(query.month, 10) || (now.getMonth() + 1)));
    const periodStart = query.start_date || (allYear ? `${year}-01-01` : `${year}-${String(month).padStart(2, '0')}-01`);
    const lastDay = allYear ? new Date(year, 12, 0) : new Date(year, month, 0);
    const endDate =
        query.end_date ||
        `${lastDay.getFullYear()}-${String(lastDay.getMonth() + 1).padStart(2, '0')}-${String(
            lastDay.getDate()
        ).padStart(2, '0')}`;
    return { month, year, startDate: periodStart, endDate };
}

function mobileFinanceNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function mobileFinanceCategories(type) {
    return new Promise((resolve, reject) => {
        const params = [];
        let sql = 'SELECT id, type, name, subcategories FROM finance_categories';
        if (type) {
            sql += ' WHERE type = ?';
            params.push(type);
        }
        sql += ' ORDER BY name ASC';
        db.all(sql, params, (err, rows) => {
            if (err) return reject(err);
            resolve(
                (rows || []).map((row) => {
                    let subcategories = [];
                    try {
                        subcategories = row.subcategories ? JSON.parse(row.subcategories) : [];
                    } catch (_) {
                        subcategories = [];
                    }
                    return { ...sqliteJsonSafeRow(row), subcategories };
                })
            );
        });
    });
}

const MOBILE_FINANCE_PAYMENT_METHODS = ['Cash', 'Transfer Bank', 'E-Wallet', 'Kartu Kredit'];

function phoneVariantsForEmployeeLookup(rawPhone) {
    const norm = normalizePhone(rawPhone || '');
    const v = new Set();
    const raw = rawPhone != null ? String(rawPhone).trim() : '';
    if (raw) v.add(raw);
    if (norm) {
        v.add(norm);
        v.add(`+${norm}`);
        if (norm.startsWith('62') && norm.length > 2) {
            v.add(`0${norm.slice(2)}`);
        }
    }
    return [...v].filter(Boolean);
}

function jakartaAttendanceTodayYmd() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());
}

function extractTimePart(value) {
    if (value == null) return null;
    const raw = String(value).trim();
    if (!raw) return null;
    const m = raw.match(/(\d{2}):(\d{2})(?::\d{2})?$/);
    if (!m) return null;
    return { hour: parseInt(m[1], 10), minute: parseInt(m[2], 10) };
}

function calculateLateMinutes(actualTs, shiftCheckInTime) {
    const actual = extractTimePart(actualTs);
    const shift = extractTimePart(shiftCheckInTime);
    if (!actual || !shift) return 0;
    const actualMinutes = (actual.hour * 60) + actual.minute;
    const shiftMinutes = (shift.hour * 60) + shift.minute;
    return Math.max(0, actualMinutes - shiftMinutes);
}

/** Grace setelah jam pulang shift sebelum absen pulang otomatis. */
const AUTO_CHECKOUT_GRACE_MINUTES = 10;

function shiftEndEpochMsForAutoCheckout(attendanceDateYmd, shiftCheckOutTime, checkInTs) {
    const out = extractTimePart(shiftCheckOutTime);
    if (!out) return NaN;
    const ymd = attendanceDateYmd || jakartaAttendanceTodayYmd();
    const iso = `${ymd}T${String(out.hour).padStart(2, '0')}:${String(out.minute).padStart(2, '0')}:00+07:00`;
    let endMs = Date.parse(iso);
    if (!Number.isFinite(endMs)) return NaN;
    const inPart = extractTimePart(checkInTs);
    const outMin = out.hour * 60 + out.minute;
    if (inPart) {
        const inMin = inPart.hour * 60 + inPart.minute;
        if (outMin <= inMin) {
            endMs += 24 * 60 * 60 * 1000;
        }
    }
    return endMs;
}

function shouldAutoCheckOutNow(row, shiftCheckOutTime, graceMinutes = AUTO_CHECKOUT_GRACE_MINUTES) {
    if (!row || !row.check_in || row.check_out) return false;
    const endMs = shiftEndEpochMsForAutoCheckout(row.date, shiftCheckOutTime, row.check_in);
    if (!Number.isFinite(endMs)) return false;
    return Date.now() >= endMs + graceMinutes * 60 * 1000;
}

function performAutoCheckOut(attendanceId, existingNotes, cb) {
    const ts = getLocalTimestamp();
    const tag = '[AUTO_CHECKOUT] Pulang otomatis (lewat jam shift +10 menit)';
    const notes = existingNotes ? `${String(existingNotes)} | ${tag}` : tag;
    db.run(
        `UPDATE employee_attendance SET check_out = ?, notes = ?, updated_at = datetime('now','localtime') WHERE id = ?`,
        [ts, notes, attendanceId],
        (err) => cb(err, ts)
    );
}

function formatShiftTimeLabel(timeValue) {
    const t = extractTimePart(timeValue);
    if (!t) return '';
    return `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
}

function haversineMeters(lat1, lng1, lat2, lng2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const R = 6371000;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
        Math.sin(dLng / 2) * Math.sin(dLng / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

function parseAttendanceBranchQrPayload(rawQr) {
    if (!rawQr) return null;
    try {
        const parsed = JSON.parse(String(rawQr));
        if (!parsed || parsed.type !== 'attendance_branch') return null;
        const out = {};
        if (parsed.id != null) {
            const id = parseInt(parsed.id, 10);
            if (Number.isFinite(id) && id > 0) out.id = id;
        }
        if (parsed.latitude != null) {
            const latitude = Number(parsed.latitude);
            if (Number.isFinite(latitude)) out.latitude = latitude;
        }
        if (parsed.longitude != null) {
            const longitude = Number(parsed.longitude);
            if (Number.isFinite(longitude)) out.longitude = longitude;
        }
        if (parsed.branch_name != null) out.branch_name = String(parsed.branch_name);
        return Object.keys(out).length ? out : null;
    } catch (_) {
        return null;
    }
}

function toDhmsFromSeconds(rawSeconds) {
    const secs = Number(rawSeconds);
    if (!Number.isFinite(secs) || secs < 0) return null;
    const total = Math.floor(secs);
    const d = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (d > 0) return `${d}d ${h}h ${m}m ${s}s`;
    if (h > 0) return `${h}h ${m}m ${s}s`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
}

function mapInstallPriority(p) {
    const u = String(p || 'normal').toLowerCase();
    if (u === 'urgent' || u === 'high') return 'HIGH';
    if (u === 'normal') return 'NORMAL';
    return 'MEDIUM';
}

function mapDisplayStatusInstall(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'completed' || s === 'cancelled') return 'closed';
    return s || 'scheduled';
}

function mapDisplayStatusTrouble(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'resolved' || s === 'closed') return 'closed';
    if (s === 'in_progress') return 'in_progress';
    return s || 'open';
}

/** Kondisi SQL: baris customers (alias cu) ↔ trouble_reports (alias tr) adalah pelanggan yang sama. */
function sqlTroubleTicketCustomerMatch(cu, tr) {
    const digits = (expr) =>
        `REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(IFNULL(${expr}, ''), ' ', ''), '-', ''), '+', ''), '(', ''), ')', '')`;
    return `(
        (NULLIF(${tr}.customer_id, 0) IS NOT NULL AND CAST(${cu}.id AS INTEGER) = CAST(${tr}.customer_id AS INTEGER))
        OR (
            NULLIF(TRIM(IFNULL(${cu}.phone, '')), '') IS NOT NULL
            AND NULLIF(TRIM(IFNULL(${tr}.phone, '')), '') IS NOT NULL
            AND LOWER(TRIM(IFNULL(${cu}.phone, ''))) = LOWER(TRIM(IFNULL(${tr}.phone, '')))
        )
        OR (
            NULLIF(TRIM(IFNULL(${cu}.phone, '')), '') IS NOT NULL
            AND NULLIF(TRIM(IFNULL(${tr}.phone, '')), '') IS NOT NULL
            AND REPLACE(REPLACE(REPLACE(LOWER(TRIM(IFNULL(${cu}.phone, ''))), ' ', ''), '-', ''), '+', '') =
                REPLACE(REPLACE(REPLACE(LOWER(TRIM(IFNULL(${tr}.phone, ''))), ' ', ''), '-', ''), '+', '')
        )
        OR (
            LENGTH(${digits(`${cu}.phone`)}) >= 10
            AND LENGTH(${digits(`${tr}.phone`)}) >= 10
            AND SUBSTR(${digits(`${cu}.phone`)}, -10) = SUBSTR(${digits(`${tr}.phone`)}, -10)
        )
        OR (
            LENGTH(TRIM(IFNULL(${tr}.name, ''))) >= 3
            AND LENGTH(TRIM(IFNULL(${cu}.name, ''))) >= 3
            AND LOWER(TRIM(IFNULL(${cu}.name, ''))) = LOWER(TRIM(IFNULL(${tr}.name, '')))
        )
    )`;
}

function normalizeMobileCustomerPhone(phone) {
    if (!phone) return '';
    let p = String(phone).trim().replace(/\D/g, '');
    if (p.startsWith('0')) p = `62${p.slice(1)}`;
    if (p && !p.startsWith('62')) p = `62${p}`;
    return p;
}

function generateMobileCustomerUsername(name, phone) {
    const cleanName = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const phoneDigits = String(phone || '').slice(-4);
    const base = cleanName || 'pelanggan';
    return `${base}${phoneDigits || Date.now().toString().slice(-4)}`;
}

const {
    saveCompletionPhotoFromBase64: decodeAndSaveCompletionPhoto,
    saveStickerPhotoFromBase64: decodeAndSaveStickerPhoto
} = require('../../utils/fieldCompletionStorage');

// --- Customers (pagination) ---
router.get(['/customers/form-options', '/customers/form-option', '/customers/options'], verifyToken, allowFieldOps, async (req, res) => {
    try {
        const tenantId = resolveReqTenantId(req);
        const odpTenant = sqlTenantAnd('', tenantId);
        const areaTenant = sqlTenantAnd('', tenantId);
        const [packages, odps, areas, profilesResult] = await Promise.all([
            billingManager.getPackages(),
            new Promise((resolve, reject) => {
                db.all(
                    `SELECT id, name, code, capacity, used_ports, parent_odp_id
                     FROM odps
                     WHERE 1=1${odpTenant.sql}
                     ORDER BY name`,
                    odpTenant.params,
                    (err, rows) => (err ? reject(err) : resolve(rows || []))
                );
            }),
            new Promise((resolve, reject) => {
                db.all(
                    `SELECT id, nama_area, kode_area
                     FROM areas
                     WHERE nama_area IS NOT NULL AND TRIM(nama_area) != ''${areaTenant.sql}
                     ORDER BY nama_area ASC`,
                    areaTenant.params,
                    (err, rows) => (err ? reject(err) : resolve(rows || []))
                );
            }),
            (async () => {
                try {
                    const { getPPPoEProfiles } = require('../../config/mikrotik');
                    const result = await getPPPoEProfiles();
                    return result && result.success ? (result.data || []) : [];
                } catch (_) {
                    return [];
                }
            })()
        ]);

        const profiles = Array.isArray(profilesResult)
            ? profilesResult.map((p) => (typeof p === 'string' ? { name: p } : { name: p.name || p.profile || 'default' }))
            : [];
        if (!profiles.some((p) => p.name === 'default')) {
            profiles.unshift({ name: 'default' });
        }

        res.json({
            success: true,
            data: {
                packages: (packages || []).map((p) => ({
                    id: p.id,
                    name: p.name,
                    speed: p.speed || '',
                    price: p.price || 0,
                    pppoe_profile: p.pppoe_profile || ''
                })),
                odps: (odps || []).map((o) => ({
                    id: o.id,
                    name: o.name,
                    code: o.code,
                    capacity: o.capacity || 0,
                    used_ports: o.used_ports || 0,
                    parent_odp_id: o.parent_odp_id || null
                })),
                areas: (areas || [])
                    .filter((a) => {
                        const amAreas = getMobileAreaManagerAreaIds(req);
                        if (amAreas === null) return true;
                        return amAreas.includes(Number(a.id));
                    })
                    .map((a) => ({
                    id: a.id,
                    nama_area: a.nama_area,
                    kode_area: a.kode_area || ''
                })),
                pppoe_profiles: profiles
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] customers/form-options:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat opsi form pelanggan' });
    }
});

router.post('/customers', verifyToken, allowFieldOps, async (req, res) => {
    try {
        const body = req.body || {};
        const name = String(body.name || '').trim();
        const phone = normalizeMobileCustomerPhone(body.phone);
        const packageId = parseInt(body.package_id, 10);
        const areaId = parseInt(body.area_id, 10);

        if (!name || !phone || !Number.isFinite(packageId) || packageId <= 0 || !Number.isFinite(areaId) || areaId <= 0) {
            return res.status(400).json({
                success: false,
                message: 'Nama, nomor telepon, area, dan paket wajib diisi'
            });
        }

        const amAreas = getMobileAreaManagerAreaIds(req);
        if (amAreas !== null && !amAreas.includes(areaId)) {
            return res.status(403).json({
                success: false,
                message: 'Area pelanggan harus salah satu wilayah yang ditugaskan kepada Anda'
            });
        }

        const username = String(body.username || '').trim() || generateMobileCustomerUsername(name, phone);
        const customerData = {
            username,
            name,
            phone,
            email: body.email ? String(body.email).trim() : null,
            address: body.address ? String(body.address).trim() : null,
            area_id: areaId,
            package_id: packageId,
            odp_id: body.odp_id ? parseInt(body.odp_id, 10) : null,
            pppoe_username: body.pppoe_username ? String(body.pppoe_username).trim() : null,
            pppoe_profile: body.pppoe_profile ? String(body.pppoe_profile).trim() : null,
            auto_suspension: body.auto_suspension !== undefined ? parseInt(body.auto_suspension, 10) : 1,
            billing_day: body.billing_day ? parseInt(body.billing_day, 10) : 15,
            latitude: body.latitude !== undefined && body.latitude !== '' ? parseFloat(body.latitude) : undefined,
            longitude: body.longitude !== undefined && body.longitude !== '' ? parseFloat(body.longitude) : undefined,
            static_ip: body.static_ip ? String(body.static_ip).trim() : null,
            assigned_ip: body.assigned_ip ? String(body.assigned_ip).trim() : null,
            mac_address: body.mac_address ? String(body.mac_address).trim() : null
        };

        if (!customerData.pppoe_profile && customerData.package_id) {
            try {
                const pkg = await billingManager.getPackageById(customerData.package_id);
                if (pkg && pkg.pppoe_profile) customerData.pppoe_profile = pkg.pppoe_profile;
            } catch (_) {}
        }

        const newCustomer = await billingManager.createCustomer(customerData);

        const createNow = String(body.create_pppoe_now || body.create_pppoe_user || '').toLowerCase() === 'true';
        if (createNow) {
            try {
                const { addPPPoESecret } = require('../../config/mikrotik');
                const pppUser = customerData.pppoe_username || username;
                const pppProfile = customerData.pppoe_profile || 'default';
                const pppPass =
                    body.pppoe_password && String(body.pppoe_password).trim().length >= 6
                        ? String(body.pppoe_password).trim()
                        : pppUser;
                await addPPPoESecret(pppUser, pppPass, pppProfile, '');
            } catch (mkErr) {
                logger.warn('[mobile-adapter] create PPPoE secret failed:', mkErr.message || mkErr);
            }
        }

        res.json({
            success: true,
            message: 'Pelanggan berhasil ditambahkan',
            data: newCustomer,
            customer: newCustomer,
            prefill_installation:
                body.save_mode === 'save_and_create_task'
                    ? {
                          customer_id: newCustomer.id,
                          customer_name: newCustomer.name || name,
                          customer_phone: newCustomer.phone || phone,
                          customer_address:
                              newCustomer.address != null && newCustomer.address !== ''
                                  ? newCustomer.address
                                  : customerData.address || '',
                          package_id: packageId,
                          pppoe_username: customerData.pppoe_username || '',
                          pppoe_password: body.pppoe_password || ''
                      }
                    : null,
            redirect_to_task:
                body.save_mode === 'save_and_create_task'
                    ? '/admin/installations/create?prefill_customer=1'
                    : null
        });
    } catch (error) {
        logger.error('[mobile-adapter] customers add:', error);
        res.status(500).json({
            success: false,
            message: error.message || 'Gagal menambah pelanggan'
        });
    }
});

router.get('/customers', verifyToken, allowFieldOps, async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;
    const search = (req.query.search && String(req.query.search).trim()) || '';
    const status = (req.query.status && String(req.query.status).trim()) || '';
    const adminFilter = (req.query.admin_filter && String(req.query.admin_filter).trim().toLowerCase()) || '';
    const connectionFilter = (req.query.connection && String(req.query.connection).trim().toLowerCase()) || '';
    const area = (req.query.area && String(req.query.area).trim()) || '';
    const locationStatus = (req.query.location_status && String(req.query.location_status).trim().toLowerCase()) || '';
    const now = new Date();
    const filterYear = Math.max(2000, parseInt(req.query.year, 10) || now.getFullYear());
    const allYear = String(req.query.month || '').toLowerCase() === 'all' || String(req.query.month || '') === '0';
    const filterMonth = allYear ? 0 : Math.min(12, Math.max(1, parseInt(req.query.month, 10) || (now.getMonth() + 1)));
    const periodStart = allYear ? `${filterYear}-01-01` : `${filterYear}-${String(filterMonth).padStart(2, '0')}-01`;
    const periodEndDate = allYear ? new Date(filterYear + 1, 0, 1) : new Date(filterYear, filterMonth, 1);
    const periodEnd = `${periodEndDate.getFullYear()}-${String(periodEndDate.getMonth() + 1).padStart(2, '0')}-01`;

    const params = [];
    let where = '1=1';
    let activePppoeLoginSet = new Set();
    let pppoeProbeOk = false;
    try {
        const { getActivePppoeLoginNamesSetWithUptimeMap } = require('../../config/mikrotik');
        // Scan /ppp/active meski SKIP_HEAVY — kalau tidak, filter Online jadi AND 1=0 (list kosong).
        const batch = await getActivePppoeLoginNamesSetWithUptimeMap({
            maxWaitMs: 9000,
            mikrotikTimeoutMs: 9000,
            namesOnly: true,
            skipMikrotik: false,
            forceRefresh: false
        });
        activePppoeLoginSet = batch.names || new Set();
        pppoeProbeOk = batch.ok === true && activePppoeLoginSet.size > 0;
        if (!pppoeProbeOk) {
            logger.warn(
                `[mobile-adapter] customers PPPoE probe tidak andal (ok=${batch.ok}, size=${activePppoeLoginSet.size})`
            );
        }
    } catch (e) {
        logger.warn('[mobile-adapter] customers PPPoE active set:', e.message || e);
        pppoeProbeOk = false;
    }
    const activePppoeLogins = Array.from(activePppoeLoginSet || [])
        .map((name) => String(name || '').trim().toLowerCase())
        .filter(Boolean);
    activePppoeLoginSet = new Set(activePppoeLogins);
    const customerLoginExpr = "LOWER(TRIM(COALESCE(NULLIF(c.pppoe_username, ''), NULLIF(c.username, ''), '')))";
    const addConnectionFilter = () => {
        if (connectionFilter === 'online') {
            if (!pppoeProbeOk || activePppoeLogins.length === 0) {
                // Probe gagal / kosong: jangan AND 1=0 (bikin list Total Pelanggan kosong).
                // Biarkan tanpa filter koneksi; kartu Online tetap 0 via connection_summary.
                return;
            }
            where += ` AND ${customerLoginExpr} IN (${activePppoeLogins.map(() => '?').join(',')})`;
            params.push(...activePppoeLogins);
        } else if (connectionFilter === 'offline') {
            if (!pppoeProbeOk || activePppoeLogins.length === 0) {
                // Probe gagal: tampilkan semua (jangan kosongkan list).
                return;
            }
            where += ` AND (${customerLoginExpr} = '' OR ${customerLoginExpr} NOT IN (${activePppoeLogins.map(() => '?').join(',')}))`;
            params.push(...activePppoeLogins);
        }
    };
    if (hasTenantContext()) {
        where += ' AND c.tenant_id = ?';
        params.push(getTenantId());
    }
    const areaManagerIds = getMobileAreaManagerAreaIds(req);
    if (areaManagerIds !== null) {
        const areaScope = billingManager._sqlCustomerInAreaIds('c', areaManagerIds);
        where += ` AND ${areaScope.clause}`;
        params.push(...areaScope.params);
    }
    const role = req.user && req.user.role;
    const addInvoiceFilter = (dateExpr, invoiceStatus) => {
        where += ` AND EXISTS (
            SELECT 1 FROM invoices i
            WHERE i.customer_id = c.id
              AND date(${dateExpr}) >= date(?)
              AND date(${dateExpr}) < date(?)
              AND LOWER(COALESCE(i.status, '')) = ?
              AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)
        )`;
        params.push(periodStart, periodEnd, invoiceStatus);
    };
    const addPaymentFilter = (online) => {
        const methodFilter = online
            ? `(
                LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%transfer%'
                OR LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%online%'
                OR LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%qris%'
                OR LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%gateway%'
              )`
            : `LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%transfer%'
              AND LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%online%'
              AND LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%qris%'
              AND LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%gateway%'`;
        where += ` AND EXISTS (
            SELECT 1 FROM payments p
            INNER JOIN invoices i ON i.id = p.invoice_id
            WHERE i.customer_id = c.id
              AND date(COALESCE(p.payment_date, '1970-01-01')) >= date(?)
              AND date(COALESCE(p.payment_date, '1970-01-01')) < date(?)
              AND ${methodFilter}
              AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)
        )`;
        params.push(periodStart, periodEnd);
    };

    if (adminFilter && isAdminLike(role)) {
        if (adminFilter === 'all') {
            where += " AND date(COALESCE(c.join_date, c.created_at, '1970-01-01')) < date(?)";
            params.push(periodEnd);
        } else if (adminFilter === 'active') {
            where += " AND LOWER(COALESCE(c.status, '')) IN ('active', 'aktif') AND date(COALESCE(c.join_date, c.created_at, '1970-01-01')) < date(?)";
            params.push(periodEnd);
        } else if (adminFilter === 'new') {
            where += " AND date(COALESCE(c.join_date, c.created_at, '1970-01-01')) >= date(?) AND date(COALESCE(c.join_date, c.created_at, '1970-01-01')) < date(?)";
            params.push(periodStart, periodEnd);
        } else if (adminFilter === 'isolir') {
            where += " AND LOWER(COALESCE(c.status, '')) IN ('suspended', 'isolir') AND date(COALESCE(c.join_date, c.created_at, '1970-01-01')) < date(?)";
            params.push(periodEnd);
        } else if (adminFilter === 'inactive' || adminFilter === 'nonaktif') {
            where += " AND LOWER(COALESCE(c.status, '')) IN ('inactive', 'nonaktif') AND date(COALESCE(c.join_date, c.created_at, '1970-01-01')) < date(?)";
            params.push(periodEnd);
        } else if (adminFilter === 'unpaid') {
            addInvoiceFilter("COALESCE(i.created_at, i.due_date, '1970-01-01')", 'unpaid');
        } else if (adminFilter === 'paid') {
            addInvoiceFilter("COALESCE(i.payment_date, i.created_at, '1970-01-01')", 'paid');
        } else if (adminFilter === 'cash') {
            addPaymentFilter(false);
        } else if (adminFilter === 'online') {
            addPaymentFilter(true);
        } else if (adminFilter === 'overdue' || adminFilter === 'arrears') {
            where += ` AND EXISTS (
                SELECT 1 FROM invoices i
                WHERE i.customer_id = c.id
                  AND LOWER(COALESCE(i.status, '')) = 'unpaid'
                  AND date(i.due_date) < date('now', 'localtime')
                  AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)
            )`;
        }
    } else if (status) {
        const techId = role === 'technician' ? parseTechnicianId(req) : null;
        const isGangguanFilter = status.toLowerCase() === 'isolated';
        if (isGangguanFilter && role === 'technician' && techId) {
            // App "Gangguan" = status isolated + pelanggan yang punya tiket gangguan aktif ditugaskan ke teknisi ini
            const trMatch = sqlTroubleTicketCustomerMatch('cu', 'tr');
            where += ` AND (
                LOWER(c.status) = LOWER(?)
                OR c.id IN (
                    SELECT cu.id FROM customers cu
                    INNER JOIN trouble_reports tr ON ${trMatch}
                    WHERE (tr.assigned_technician_id = ? OR CAST(tr.assigned_technician_id AS TEXT) = ?)
                      AND LOWER(IFNULL(tr.status, '')) NOT IN ('closed', 'resolved')
                )
            )`;
            params.push(status, techId, String(techId));
        } else {
            where += ' AND LOWER(c.status) = LOWER(?)';
            params.push(status);
        }
    }
    if (search) {
        where +=
            ' AND (c.name LIKE ? OR c.phone LIKE ? OR CAST(c.customer_id AS TEXT) LIKE ? OR c.username LIKE ? OR IFNULL(c.pppoe_username, \'\') LIKE ? OR IFNULL(c.email, \'\') LIKE ?)';
        const like = `%${search.replace(/%/g, '')}%`;
        params.push(like, like, like, like, like, like);
    }
    if (area) {
        where += " AND LOWER(COALESCE(NULLIF(TRIM(c.area), ''), ar.nama_area, '')) = LOWER(?)";
        params.push(area);
    }
    if (locationStatus === 'tagged') {
        where += ' AND c.latitude IS NOT NULL AND c.longitude IS NOT NULL';
    } else if (locationStatus === 'untagged') {
        where += ' AND (c.latitude IS NULL OR c.longitude IS NULL)';
    }

    const connectionSummaryWhere = where;
    const connectionSummaryBaseParams = params.slice();
    addConnectionFilter();

    const summaryParams = params.slice();
    const summarySql = `
        SELECT COUNT(DISTINCT c.id) AS total_count,
               COALESCE(SUM(
                   CASE WHEN p.price IS NOT NULL
                        THEN ROUND(p.price * (1.0 + COALESCE(p.tax_rate, 0) / 100.0))
                        ELSE 0
                   END
               ), 0) AS total_amount
        FROM customers c
        LEFT JOIN packages p ON c.package_id = p.id
        LEFT JOIN areas ar ON c.area_id = ar.id
        WHERE ${where}
    `;
    const connectionSummarySql = activePppoeLogins.length > 0
        ? `
            SELECT COUNT(DISTINCT c.id) AS total_count,
                   SUM(CASE WHEN ${customerLoginExpr} IN (${activePppoeLogins.map(() => '?').join(',')})
                            THEN 1 ELSE 0 END) AS online_count
            FROM customers c
            LEFT JOIN areas ar ON c.area_id = ar.id
            WHERE ${connectionSummaryWhere}
        `
        : `
            SELECT COUNT(DISTINCT c.id) AS total_count,
                   0 AS online_count
            FROM customers c
            LEFT JOIN areas ar ON c.area_id = ar.id
            WHERE ${connectionSummaryWhere}
        `;
    const connectionSummaryParams = activePppoeLogins.length > 0
        ? [...activePppoeLogins, ...connectionSummaryBaseParams]
        : connectionSummaryBaseParams;

    const sql = `
        SELECT c.id, c.customer_id, c.name, c.phone, c.email, c.status, c.address,
               c.username, c.join_date, c.created_at,
               c.area_id, c.latitude, c.longitude, c.pppoe_username,
               COALESCE(NULLIF(TRIM(c.area), ''), ar.nama_area, '') AS area,
               ar.nama_area AS nama_area,
               p.name AS profile,
               p.name AS package_name,
               COALESCE(p.price, 0) AS package_price,
               COALESCE(p.tax_rate, 0) AS package_tax_rate,
               CASE WHEN p.price IS NOT NULL
                    THEN ROUND(p.price * (1.0 + COALESCE(p.tax_rate, 0) / 100.0))
                    ELSE 0
               END AS package_amount,
               (SELECT COUNT(*) FROM invoices i
                WHERE i.customer_id = c.id
                  AND date(COALESCE(i.created_at, i.due_date, '1970-01-01')) >= date('${periodStart}')
                  AND date(COALESCE(i.created_at, i.due_date, '1970-01-01')) < date('${periodEnd}')
                  AND LOWER(COALESCE(i.status, '')) = 'unpaid'
                  AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)) AS invoice_unpaid_count,
               (SELECT COALESCE(SUM(i.amount), 0) FROM invoices i
                WHERE i.customer_id = c.id
                  AND date(COALESCE(i.created_at, i.due_date, '1970-01-01')) >= date('${periodStart}')
                  AND date(COALESCE(i.created_at, i.due_date, '1970-01-01')) < date('${periodEnd}')
                  AND LOWER(COALESCE(i.status, '')) = 'unpaid'
                  AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)) AS invoice_unpaid_amount,
               (SELECT COUNT(*) FROM invoices i
                WHERE i.customer_id = c.id
                  AND date(COALESCE(i.payment_date, i.created_at, '1970-01-01')) >= date('${periodStart}')
                  AND date(COALESCE(i.payment_date, i.created_at, '1970-01-01')) < date('${periodEnd}')
                  AND LOWER(COALESCE(i.status, '')) = 'paid'
                  AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)) AS invoice_paid_count,
               (SELECT COALESCE(SUM(i.amount), 0) FROM invoices i
                WHERE i.customer_id = c.id
                  AND date(COALESCE(i.payment_date, i.created_at, '1970-01-01')) >= date('${periodStart}')
                  AND date(COALESCE(i.payment_date, i.created_at, '1970-01-01')) < date('${periodEnd}')
                  AND LOWER(COALESCE(i.status, '')) = 'paid'
                  AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)) AS invoice_paid_amount
        FROM customers c
        LEFT JOIN packages p ON c.package_id = p.id
        LEFT JOIN areas ar ON c.area_id = ar.id
        WHERE ${where}
        ORDER BY c.id DESC
        LIMIT ? OFFSET ?
    `;
    params.push(limit, offset);

    try {
        const [summaryRow, connectionSummaryRow, rows] = await Promise.all([
            dbGetP(summarySql, summaryParams),
            dbGetP(connectionSummarySql, connectionSummaryParams),
            dbAllP(sql, params),
        ]);

        const enriched = await new Promise((resolve, reject) => {
            attachAreaNamesFromMaster(rows || [], (areaErr, result) => {
                if (areaErr) reject(areaErr);
                else resolve(result || []);
            }, resolveReqTenantId(req));
        });

        const list = (enriched || []).map((r) => {
            const safe = sqliteJsonSafeRow(r);
            const login = String(safe.pppoe_username || safe.username || '').trim().toLowerCase();
            let pppoeActive = null;
            if (login && pppoeProbeOk) {
                pppoeActive = activePppoeLoginSet.has(login);
            } else if (login && !pppoeProbeOk) {
                pppoeActive = null;
            } else {
                pppoeActive = false;
            }
            return {
                ...safe,
                area: resolveCustomerAreaLabel(safe),
                pppoe_active: pppoeActive,
                ip_address: safe.pppoe_username ? 'PPPoE' : 'DHCP/Dynamic'
            };
        });
        const totalCount = summaryRow ? parseInt(summaryRow.total_count, 10) || 0 : 0;
        const connectionTotal = connectionSummaryRow ? parseInt(connectionSummaryRow.total_count, 10) || 0 : 0;
        const connectionOnline = pppoeProbeOk
            ? connectionSummaryRow
                ? parseInt(connectionSummaryRow.online_count, 10) || 0
                : 0
            : 0;
        const connectionOffline = pppoeProbeOk
            ? Math.max(0, connectionTotal - connectionOnline)
            : 0;
        return res.json({
            success: true,
            data: list,
            pagination: {
                page,
                limit,
                total: totalCount,
                hasMore: offset + list.length < totalCount
            },
            summary: {
                total_count: totalCount,
                total_amount: summaryRow ? Number(summaryRow.total_amount) || 0 : 0
            },
            connection_summary: {
                total: connectionTotal,
                online: connectionOnline,
                offline: connectionOffline,
                probe_ok: pppoeProbeOk
            }
        });
    } catch (err) {
        logger.error('[mobile-adapter] customers:', err);
        return res.status(500).json({ success: false, message: 'Gagal memuat pelanggan' });
    }
});

router.get('/customers/:customerId/ppp-session', verifyToken, requireTechnician, requireAreaManagerCustomerParam, async (req, res) => {
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    const tenantId = hasTenantContext() ? getTenantId() : (req.tenantId ?? null);
    try {
        const customer = await new Promise((resolve, reject) => {
            const params = [customerId];
            let sql = 'SELECT id, pppoe_username, username, join_date, created_at FROM customers WHERE id = ?';
            if (tenantId != null) {
                sql += ' AND tenant_id = ?';
                params.push(tenantId);
            }
            db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
        });
        if (!customer) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }
        const joinDate = customer.join_date || customer.created_at || null;
        const login =
            (customer.pppoe_username && String(customer.pppoe_username).trim()) ||
            (customer.username && String(customer.username).trim()) ||
            '';
        if (!login) {
            return res.json({
                success: true,
                data: {
                    online: false,
                    join_date: joinDate,
                    login_checked: '',
                    mac_address: null,
                    ip_address: null,
                    uptime: null
                }
            });
        }

        const {
            getUserAuthModeAsync,
            getActivePPPoEConnectionsRadius,
            collectMikrotikPppActiveSessionsByLoginMap,
            getMikrotikConnectionForRouter,
            getMikrotikConnection
        } = require('../../config/mikrotik');
        const authMode = await getUserAuthModeAsync();

        let session = null;
        let mikrotikSession = null;
        const findMikrotikSessionByLogin = async (pppoeLogin) => {
            const _rt = billingManager._tenantWhere('');
            const _rtWhere = _rt.sql ? ` WHERE tenant_id = ${parseInt(_rt.params[0], 10)}` : '';
            const routers = await new Promise((resolve, reject) => {
                db.all('SELECT * FROM routers' + _rtWhere + ' ORDER BY id ASC', [], (err, rows) =>
                    err ? reject(err) : resolve(rows || [])
                );
            });
            for (const r of (Array.isArray(routers) ? routers : [])) {
                try {
                    const conn = await getMikrotikConnectionForRouter(r);
                    const rows = await conn.write('/ppp/active/print', [`?name=${pppoeLogin}`]);
                    if (Array.isArray(rows) && rows.length > 0) {
                        return rows[0];
                    }
                } catch (_) {}
            }
            try {
                const conn = await getMikrotikConnection();
                if (!conn) return null;
                const rows = await conn.write('/ppp/active/print', [`?name=${pppoeLogin}`]);
                if (Array.isArray(rows) && rows.length > 0) {
                    return rows[0];
                }
            } catch (_) {}
            return null;
        };

        if (authMode === 'radius') {
            const mikrotikByLogin = await collectMikrotikPppActiveSessionsByLoginMap();
            mikrotikSession = mikrotikByLogin.get(login) || null;
            session = mikrotikSession;
            if (!session) {
                const active = await getActivePPPoEConnectionsRadius();
                if (Array.isArray(active)) {
                    session = active.find((a) => String(a.name || '').trim() === login) || null;
                }
            }
        } else {
            session = await findMikrotikSessionByLogin(login);
            mikrotikSession = session;
        }

        const source = mikrotikSession || session;
        const macAddress = source
            ? (
                source['caller-id'] ||
                source.caller_id ||
                source.callerid ||
                source['mac-address'] ||
                source.mac_address ||
                source.mac ||
                null
            )
            : null;
        const ipAddress = source
            ? (
                source.address ||
                source.ip ||
                source.framedipaddress ||
                null
            )
            : null;
        const rawUptime = source
            ? (
                source.uptime ||
                source.session_time ||
                null
            )
            : null;
        const uptime =
            typeof rawUptime === 'number' || /^\d+$/.test(String(rawUptime || ''))
                ? (toDhmsFromSeconds(rawUptime) || String(rawUptime))
                : (rawUptime || null);

        return res.json({
            success: true,
            data: {
                online: Boolean(session || mikrotikSession),
                join_date: joinDate,
                auth_mode: authMode || 'unknown',
                login_checked: login,
                mac_address: macAddress,
                ip_address: ipAddress,
                uptime: uptime
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] customers/:id/ppp-session', error);
        return res.status(500).json({ success: false, message: error.message || 'Gagal memuat sesi PPPoE' });
    }
});

/** Trafik PPPoE satu pelanggan (hanya dipanggil dari layar detail, bukan daftar). */
async function respondCustomerPppoeTraffic(res, customerId, tenantId) {
    // Dipisah dari SKIP_HEAVY supaya bisa di-on mipil (on-demand, bukan poll massal).
    if (String(process.env.SKIP_CUSTOMER_PPPOE_TRAFFIC || '').trim() === '1') {
        return res.json({ success: true, paused: true, data: { rx_mbps: 0, tx_mbps: 0, message: 'trafik di-pause sementara' } });
    }
    const customer = await new Promise((resolve, reject) => {
        db.get(
            'SELECT id, pppoe_username, username FROM customers WHERE id = ? AND tenant_id = ?',
            [customerId, tenantId],
            (err, row) => (err ? reject(err) : resolve(row || null))
        );
    });
    if (!customer) {
        return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
    }
    const { getCustomerPppoeTraffic } = require('../../config/pppoeTraffic');
    const data = await getCustomerPppoeTraffic(customer, tenantId);
    return res.json({ success: true, data });
}

router.get('/customers/:customerId/traffic', verifyToken, requireTechnician, requireAreaManagerCustomerParam, async (req, res) => {
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    try {
        return await respondCustomerPppoeTraffic(res, customerId, tenantId);
    } catch (error) {
        logger.error('[mobile-adapter] customers/:id/traffic', error);
        return res.status(500).json({ success: false, message: error.message || 'Gagal memuat trafik' });
    }
});

/** Hapus sesi /ppp/active pelanggan di semua NAS tenant agar CPE dial ulang PPPoE. */
router.post('/customers/:customerId/ppp-reconnect', verifyToken, requireTechnician, requireAreaManagerCustomerParam, async (req, res) => {
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    try {
        const customer = await dbGetP(
            'SELECT id, pppoe_username, username FROM customers WHERE id = ? AND tenant_id = ?',
            [customerId, tenantId]
        );
        if (!customer) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }
        const login =
            (customer.pppoe_username && String(customer.pppoe_username).trim()) ||
            (customer.username && String(customer.username).trim()) ||
            '';
        if (!login) {
            return res.status(400).json({ success: false, message: 'Login PPPoE pelanggan belum diatur' });
        }

        const { disconnectPPPoEUser } = require('../../config/mikrotik');
        const routers = await dbAllP('SELECT * FROM routers WHERE tenant_id = ? ORDER BY id', [tenantId]);
        if (!routers || routers.length === 0) {
            return res.status(400).json({ success: false, message: 'Tidak ada router yang dikonfigurasi' });
        }

        let disconnected = 0;
        const routersHit = [];
        const failures = [];
        for (const r of routers) {
            const result = await disconnectPPPoEUser(login, r);
            if (result && result.success === false) {
                failures.push(r.name || r.nas_ip || String(r.id));
            } else if (result && result.disconnected > 0) {
                disconnected += result.disconnected;
                routersHit.push(r.name || r.nas_ip || String(r.id));
            }
        }

        logger.info(
            `[mobile-adapter] ppp-reconnect ${login} by ${req.user && (req.user.username || req.user.id)}: ` +
            `${disconnected} sesi diputus (${routersHit.join(', ') || '-'})`
        );

        if (disconnected === 0 && failures.length === routers.length) {
            return res.status(502).json({ success: false, message: 'Gagal terhubung ke router' });
        }
        return res.json({
            success: true,
            disconnected,
            routers: routersHit,
            message: disconnected > 0
                ? `Sesi PPPoE ${login} diputus, menunggu modem konek ulang`
                : `${login} tidak sedang online`
        });
    } catch (error) {
        logger.error('[mobile-adapter] customers/:id/ppp-reconnect', error);
        return res.status(500).json({ success: false, message: error.message || 'Gagal reconnect PPPoE' });
    }
});

router.get('/customers/:customerId/payment-history', verifyToken, allowFieldOps, async (req, res) => {
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    if (!(await assertMobileAreaManagerCustomer(req, customerId))) {
        return res.status(403).json({ success: false, message: 'Pelanggan di luar wilayah Anda' });
    }
    const tenantId = hasTenantContext() ? getTenantId() : (req.tenantId ?? null);
    try {
        // Pastikan pelanggan milik tenant aktif (cegah IDOR lintas tenant).
        if (tenantId != null) {
            const owned = await new Promise((resolve, reject) => {
                db.get(
                    'SELECT id FROM customers WHERE id = ? AND tenant_id = ?',
                    [customerId, tenantId],
                    (err, row) => (err ? reject(err) : resolve(row || null))
                );
            });
            if (!owned) {
                return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
            }
        }
        const rows = await new Promise((resolve, reject) => {
            const params = [customerId];
            let sql = `SELECT i.id, i.invoice_number, i.status, i.amount, i.created_at,
                        i.due_date, i.payment_date, i.payment_method, p.name as package_name
                 FROM invoices i
                 LEFT JOIN packages p ON i.package_id = p.id
                 WHERE i.customer_id = ?`;
            if (tenantId != null) {
                sql += ' AND i.tenant_id = ?';
                params.push(tenantId);
            }
            sql += ` ORDER BY date(COALESCE(i.payment_date, i.due_date, i.created_at, '1970-01-01')) DESC
                 LIMIT 24`;
            db.all(sql, params, (err, result) => (err ? reject(err) : resolve(result || [])));
        });
        res.json({ success: true, data: rows });
    } catch (error) {
        logger.error('[mobile-adapter] customers/payment-history', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat riwayat pembayaran' });
    }
});

router.post('/customers/:customerId/status', verifyToken, allowFieldOps, async (req, res) => {
    if (!req.user || !isAdminLike(req.user && req.user.role)) {
        return res.status(403).json({ success: false, message: 'Hanya admin' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    if (!(await assertMobileAreaManagerCustomer(req, customerId))) {
        return res.status(403).json({ success: false, message: 'Pelanggan di luar wilayah Anda' });
    }
    const status = String((req.body || {}).status || '').trim().toLowerCase();
    if (!['active', 'isolated', 'suspended'].includes(status)) {
        return res.status(400).json({ success: false, message: 'Status tidak valid' });
    }
    try {
        const customer = await billingManager.getCustomerById(customerId);
        if (!customer) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }

        const { classifyBucket } = require('../../config/customerStatus');
        if (status === 'suspended' || status === 'isolated') {
            // suspendCustomerService menulis status canonical 'suspended' (bukan 'isolated')
            const serviceSuspension = require('../../config/serviceSuspension');
            await serviceSuspension.suspendCustomerService(customer, 'Isolir manual dari aplikasi mobile admin');
        } else if (status === 'active') {
            if (classifyBucket(customer.status) === 'isolir') {
                const serviceSuspension = require('../../config/serviceSuspension');
                await serviceSuspension.restoreCustomerService(customer, 'Aktifkan manual dari aplikasi mobile admin');
            } else {
                await billingManager.setCustomerStatusById(customerId, 'active', { skipRadiusSync: true });
            }
        }

        const fresh = await billingManager.getCustomerById(customerId);
        res.json({ success: true, data: { id: customerId, status: (fresh && fresh.status) || status } });
    } catch (error) {
        logger.error('[mobile-adapter] customers/status', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memperbarui status pelanggan' });
    }
});

router.patch('/customers/:customerId/contact', verifyToken, allowFieldOps, requireAreaManagerCustomerParam, async (req, res) => {
    if (!req.user || !isAdminLike(req.user && req.user.role)) {
        return res.status(403).json({ success: false, message: 'Hanya admin' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const phone = normalizeMobileCustomerPhone(body.phone);
    const email = body.email == null ? '' : String(body.email).trim();
    const address = body.address == null ? '' : String(body.address).trim();
    if (!name || !phone) {
        return res.status(400).json({ success: false, message: 'Nama dan nomor HP wajib diisi' });
    }
    try {
        await billingManager.updateCustomerById(customerId, { name, phone, email, address });
        res.json({ success: true, data: { id: customerId, name, phone, email, address } });
    } catch (error) {
        logger.error('[mobile-adapter] customers/contact', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal menyimpan info kontak' });
    }
});

router.patch('/customers/:customerId/package', verifyToken, allowFieldOps, requireAreaManagerCustomerParam, async (req, res) => {
    if (!req.user || !isAdminLike(req.user && req.user.role)) {
        return res.status(403).json({ success: false, message: 'Hanya admin' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    const packageId = parseInt(String((req.body || {}).package_id), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    if (!Number.isFinite(packageId) || packageId <= 0) {
        return res.status(400).json({ success: false, message: 'Paket tidak valid' });
    }
    try {
        const pkg = await billingManager.getPackageById(packageId);
        if (!pkg) {
            return res.status(404).json({ success: false, message: 'Paket tidak ditemukan' });
        }
        await billingManager.updateCustomerById(customerId, {
            package_id: packageId,
            pppoe_profile: pkg.pppoe_profile || undefined
        });
        res.json({
            success: true,
            data: {
                id: customerId,
                package_id: packageId,
                package_name: pkg.name || ''
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] customers/package', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal menyimpan paket pelanggan' });
    }
});

router.get('/customers/location-summary', verifyToken, allowFieldOps, async (req, res) => {
    const role = req.user && req.user.role;
    try {
        if (role === 'collector') {
            const collectorId = parseCollectorId(req);
            if (!collectorId) {
                return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
            }
            const list = await billingManager.getCollectorCustomers(collectorId);
            let tagged = 0;
            let untagged = 0;
            for (const row of list || []) {
                if (customerRowHasLocationTag(row)) tagged += 1;
                else untagged += 1;
            }
            return res.json({
                success: true,
                data: { tagged, untagged, total: tagged + untagged }
            });
        }

        const params = [];
        let where = '1=1';
        if (hasTenantContext()) {
            where += ' AND c.tenant_id = ?';
            params.push(getTenantId());
        }
        const amAreas = getMobileAreaManagerAreaIds(req);
        if (amAreas !== null) {
            where += ` AND ${sqlAreaManagerCustomerScope('c', amAreas)}`;
        }
        const summarySql = `
            SELECT
                SUM(CASE WHEN c.latitude IS NOT NULL AND c.longitude IS NOT NULL THEN 1 ELSE 0 END) AS tagged,
                SUM(CASE WHEN c.latitude IS NULL OR c.longitude IS NULL THEN 1 ELSE 0 END) AS untagged,
                COUNT(*) AS total
            FROM customers c
            WHERE ${where}
        `;
        db.get(summarySql, params, (err, row) => {
            if (err) {
                return res.status(500).json({ success: false, message: err.message });
            }
            const tagged = Number(row && row.tagged) || 0;
            const untagged = Number(row && row.untagged) || 0;
            const total = Number(row && row.total) || tagged + untagged;
            res.json({ success: true, data: { tagged, untagged, total } });
        });
    } catch (error) {
        logger.error('[mobile-adapter] customers/location-summary', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat ringkasan tag' });
    }
});

router.get('/customers/search', verifyToken, allowFieldOps, async (req, res) => {
    const q = (req.query.q && String(req.query.q).trim()) || '';
    if (q.length < 1) {
        return res.json({ success: true, data: [] });
    }
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    try {
        const searchOpts = { tenantId, limit: 100 };
        const amAreas = getMobileAreaManagerAreaIds(req);
        if (amAreas !== null) searchOpts.area_ids = amAreas;
        const rows = await billingManager.searchCustomers(q, searchOpts);
        attachAreaNamesFromMaster(rows || [], (areaErr, enriched) => {
            if (areaErr) {
                return res.status(500).json({ success: false, message: areaErr.message });
            }
            const data = (enriched || []).map(mapTagSearchCustomerRow);
            res.json({ success: true, data });
        }, tenantId);
    } catch (error) {
        logger.error('[mobile-adapter] customers/search', error);
        return res.status(500).json({ success: false, message: error.message || 'Gagal mencari pelanggan' });
    }
});

/** Detail satu pelanggan by numeric id — dipakai dari PPPoE aktif, dll. */
router.get('/customers/:customerId', verifyToken, allowFieldOps, requireAreaManagerCustomerParam, async (req, res) => {
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
    }
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    try {
        const row = await new Promise((resolve, reject) => {
            db.get(
                `SELECT c.id, c.customer_id, c.name, c.phone, c.email, c.status, c.address,
                        c.username, c.join_date, c.created_at, c.package_id,
                        c.area_id, c.latitude, c.longitude, c.pppoe_username,
                        COALESCE(NULLIF(TRIM(c.area), ''), ar.nama_area, '') AS area,
                        ar.nama_area AS nama_area,
                        p.name AS profile,
                        p.name AS package_name,
                        COALESCE(p.price, 0) AS package_price,
                        COALESCE(p.tax_rate, 0) AS package_tax_rate,
                        CASE WHEN p.price IS NOT NULL
                             THEN ROUND(p.price * (1.0 + COALESCE(p.tax_rate, 0) / 100.0))
                             ELSE 0
                        END AS package_amount
                 FROM customers c
                 LEFT JOIN packages p ON c.package_id = p.id AND p.tenant_id = c.tenant_id
                 LEFT JOIN areas ar ON c.area_id = ar.id AND ar.tenant_id = c.tenant_id
                 WHERE c.id = ? AND c.tenant_id = ?`,
                [customerId, tenantId],
                (err, r) => (err ? reject(err) : resolve(r || null))
            );
        });
        if (!row) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }
        attachAreaNamesFromMaster([row], (areaErr, enriched) => {
            if (areaErr) {
                return res.status(500).json({ success: false, message: areaErr.message });
            }
            const safe = sqliteJsonSafeRow((enriched && enriched[0]) || row);
            return res.json({
                success: true,
                data: {
                    ...safe,
                    area: resolveCustomerAreaLabel(safe),
                    latitude:
                        safe.latitude != null && safe.latitude !== '' && !Number.isNaN(Number(safe.latitude))
                            ? parseFloat(safe.latitude)
                            : null,
                    longitude:
                        safe.longitude != null && safe.longitude !== '' && !Number.isNaN(Number(safe.longitude))
                            ? parseFloat(safe.longitude)
                            : null
                }
            });
        }, tenantId);
    } catch (error) {
        logger.error('[mobile-adapter] customers/:customerId', error);
        return res.status(500).json({ success: false, message: error.message || 'Gagal memuat pelanggan' });
    }
});

/** Batch resolve nama area pelanggan (fallback tag pelanggan teknisi). */
router.post('/customers/resolve-areas', verifyToken, allowFieldOps, (req, res) => {
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const rawIds = req.body && req.body.ids;
    const ids = (Array.isArray(rawIds) ? rawIds : [])
        .map((v) => parseInt(String(v), 10))
        .filter((n) => Number.isFinite(n) && n > 0)
        .slice(0, 50);
    if (!ids.length) {
        return res.json({ success: true, data: {} });
    }
    const placeholders = ids.map(() => '?').join(',');
    db.all(
        `SELECT c.id, c.area_id,
                COALESCE(NULLIF(TRIM(c.area), ''), ar.nama_area, '') AS area
         FROM customers c
         LEFT JOIN areas ar ON c.area_id = ar.id AND ar.tenant_id = c.tenant_id
         WHERE c.id IN (${placeholders}) AND c.tenant_id = ?`,
        [...ids, tenantId],
        (err, rows) => {
            if (err) {
                logger.error('[mobile-adapter] customers/resolve-areas', err);
                return res.status(500).json({ success: false, message: err.message });
            }
            attachAreaNamesFromMaster(rows || [], (areaErr, enriched) => {
                if (areaErr) {
                    return res.status(500).json({ success: false, message: areaErr.message });
                }
                const data = {};
                for (const row of enriched || []) {
                    const id = row.id != null ? Number(row.id) : NaN;
                    if (!Number.isFinite(id)) continue;
                    data[String(id)] = resolveCustomerAreaLabel(row);
                }
                res.json({ success: true, data });
            }, tenantId);
        }
    );
});

/** Daftar nama area (teknisi / field ops) — untuk label pencarian tag pelanggan. */
router.get('/areas/names', verifyToken, allowFieldOps, (req, res) => {
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    db.all(
        `SELECT MIN(id) AS id, nama_area
         FROM (
             SELECT id, TRIM(nama_area) AS nama_area
             FROM areas
             WHERE tenant_id = ?
               AND nama_area IS NOT NULL AND TRIM(nama_area) != ''
             UNION ALL
             SELECT NULL AS id, TRIM(area) AS nama_area
             FROM customers
             WHERE tenant_id = ?
               AND area IS NOT NULL AND TRIM(area) != ''
         )
         WHERE nama_area IS NOT NULL AND TRIM(nama_area) != ''
         GROUP BY LOWER(nama_area)
         ORDER BY nama_area ASC`,
        [tenantId, tenantId],
        (err, rows) => {
            if (err) {
                logger.error('[mobile-adapter] areas/names', err);
                return res.status(500).json({ success: false, message: err.message });
            }
            const data = (rows || []).map((r) => ({
                id: Number(r.id),
                nama_area: String(r.nama_area || '').trim(),
            }));
            res.json({ success: true, data });
        }
    );
});

router.put('/customers/:customerId/location', verifyToken, allowFieldOps, requireAreaManagerCustomerParam, (req, res) => {
    const id = parseInt(req.params.customerId, 10);
    const body = req.body || {};
    const { latitude, longitude } = body;
    const odpRaw = body.odp_id != null ? body.odp_id : body.odpId;
    if (!Number.isFinite(id) || latitude === undefined || longitude === undefined) {
        return res.status(400).json({ success: false, message: 'Data tidak valid' });
    }
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return res.status(400).json({ success: false, message: 'Koordinat tidak valid' });
    }

    const runLocationUpdate = (odpIntId) => {
        const tenantId = hasTenantContext() ? getTenantId() : (req.tenantId ?? null);
        const tenantClause = tenantId != null ? ' AND tenant_id = ?' : '';
        const tenantParams = tenantId != null ? [tenantId] : [];
        if (odpIntId != null && Number.isFinite(odpIntId) && odpIntId > 0) {
            db.run(
                `UPDATE customers SET latitude = ?, longitude = ?, odp_id = ? WHERE id = ?${tenantClause}`,
                [lat, lng, odpIntId, id, ...tenantParams],
                function (err) {
                    if (err) {
                        return res.status(500).json({ success: false, message: err.message });
                    }
                    if (this.changes === 0) {
                        return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
                    }
                    return res.json({ success: true, message: 'Lokasi dan ODP pelanggan diperbarui' });
                }
            );
            return;
        }
        db.run(
            `UPDATE customers SET latitude = ?, longitude = ? WHERE id = ?${tenantClause}`,
            [lat, lng, id, ...tenantParams],
            function (err) {
                if (err) {
                    return res.status(500).json({ success: false, message: err.message });
                }
                if (this.changes === 0) {
                    return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
                }
                res.json({ success: true, message: 'Lokasi diperbarui' });
            }
        );
    };

    const proceedWithOdp = () => {
        if (odpRaw === undefined || odpRaw === null || String(odpRaw).trim() === '') {
            return runLocationUpdate(null);
        }
        const odpKey = String(odpRaw).trim();
        const odpTenantId = hasTenantContext() ? getTenantId() : (req.tenantId ?? null);
        const odpSql = odpTenantId != null
            ? 'SELECT id FROM odps WHERE (id = ? OR code = ? OR name = ?) AND tenant_id = ? LIMIT 1'
            : 'SELECT id FROM odps WHERE id = ? OR code = ? OR name = ? LIMIT 1';
        const odpParams = odpTenantId != null
            ? [odpKey, odpKey, odpKey, odpTenantId]
            : [odpKey, odpKey, odpKey];
        db.get(odpSql, odpParams, (eOdp, odpRow) => {
                if (eOdp) {
                    return res.status(500).json({ success: false, message: eOdp.message });
                }
                if (!odpRow) {
                    return res.status(400).json({ success: false, message: 'ODP tidak ditemukan' });
                }
                runLocationUpdate(odpRow.id);
            }
        );
    };

    const locTenantId = hasTenantContext() ? getTenantId() : (req.tenantId ?? null);
    const locSql = locTenantId != null
        ? 'SELECT latitude, longitude FROM customers WHERE id = ? AND tenant_id = ?'
        : 'SELECT latitude, longitude FROM customers WHERE id = ?';
    const locParams = locTenantId != null ? [id, locTenantId] : [id];
    db.get(locSql, locParams, (err, row) => {
        if (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
        if (!row) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }
        if (customerRowHasLocationTag(row)) {
            return res.status(409).json({
                success: false,
                message: 'Pelanggan sudah punya tag lokasi'
            });
        }
        proceedWithOdp();
    });
});

// --- Profil teknisi (sinkron dengan data web / tabel technicians) ---
router.get('/me', verifyToken, requireTechnician, denyAreaManagerTechnicianProfile, (req, res) => {
    const techId = parseTechnicianId(req);
    if (!techId) {
        return res.status(400).json({ success: false, message: 'ID teknisi tidak valid' });
    }
    db.get('SELECT * FROM technicians WHERE id = ? AND is_active = 1', [techId], (err, row) => {
        if (err) {
            logger.error('[mobile-adapter] /me', err);
            return res.status(500).json({ success: false, message: err.message });
        }
        if (!row) {
            return res.status(404).json({ success: false, message: 'Profil teknisi tidak ditemukan' });
        }
        if (row.password) delete row.password;
        const variants = phoneVariantsForEmployeeLookup(req.user.phone || req.user.username || row.phone || '');
        const ph = variants.map(() => '?').join(',');
        const meTenantId = resolveReqTenantId(req);
        const employeeQuery = variants.length && meTenantId != null
            ? `SELECT * FROM employees WHERE tenant_id = ? AND (status IS NULL OR LOWER(TRIM(status)) = 'aktif') AND TRIM(no_hp) IN (${ph}) LIMIT 1`
            : null;
        const employeeParams = employeeQuery ? [meTenantId, ...variants] : [];

        const finalize = (employeeRow) => {
            resolveEmployeePhotoPath(db, row, (ePh, relPath) => {
                if (ePh) {
                    logger.warn('[mobile-adapter] /me foto karyawan:', ePh.message);
                }
                const employeeEmail = employeeRow
                    ? (employeeRow.email || employeeRow.email_karyawan || employeeRow.mail || null)
                    : null;
                const employeeAddress = employeeRow
                    ? (employeeRow.address || employeeRow.alamat || employeeRow.address_detail || '')
                    : '';
                const data = {
                    id: row.id,
                    name: row.name,
                    role: 'technician',
                    position: row.role || 'technician',
                    phone: row.phone,
                    email: employeeEmail || row.email || null,
                    address: employeeAddress || row.notes || '',
                    area_coverage: row.area_coverage || '',
                    notes: row.notes || '',
                    whatsapp_group_id: row.whatsapp_group_id || null,
                    join_date: row.join_date || null,
                    last_login: row.last_login || null,
                    created_at: row.created_at || null,
                    support_whatsapp: getSetting('contact_whatsapp', '') || ''
                };
                if (relPath) {
                    data.photo_url = buildPhotoUrl(relPath);
                }
                res.json({ success: true, data });
            });
        };

        if (!employeeQuery) {
            return finalize(null);
        }
        db.get(employeeQuery, employeeParams, (empErr, empRow) => {
            if (empErr) {
                logger.warn('[mobile-adapter] /me employee fallback failed:', empErr.message);
                return finalize(null);
            }
            return finalize(empRow || null);
        });
    });
});

router.post('/me/photo', verifyToken, requireTechnician, denyAreaManagerTechnicianProfile, (req, res) => {
    const techId = parseTechnicianId(req);
    if (!techId) {
        return res.status(400).json({ success: false, message: 'ID teknisi tidak valid' });
    }
    const body = req.body || {};
    const photoB64 = body.photo_base64 != null ? String(body.photo_base64).trim() : '';
    if (!photoB64) {
        return res.status(400).json({ success: false, message: 'Foto wajib diisi' });
    }

    let saved;
    try {
        saved = saveTechnicianProfilePhotoFromBase64(photoB64);
    } catch (e) {
        return res.status(400).json({
            success: false,
            message: e && e.message ? e.message : 'Gagal memproses foto',
        });
    }

    const ensureTechnicianPhotoColumn = (cb) => {
        db.all('PRAGMA table_info(technicians)', [], (err, cols) => {
            if (err || !Array.isArray(cols)) return cb(err || new Error('schema technicians gagal'));
            const names = new Set(cols.map((c) => String(c.name || '').toLowerCase()));
            if (names.has('foto_path')) return cb(null, 'foto_path');
            if (names.has('photo_path')) return cb(null, 'photo_path');
            db.run('ALTER TABLE technicians ADD COLUMN foto_path TEXT', (alterErr) => {
                if (alterErr && !String(alterErr.message || '').toLowerCase().includes('duplicate')) {
                    return cb(alterErr);
                }
                cb(null, 'foto_path');
            });
        });
    };

    ensureTechnicianPhotoColumn((colErr, photoCol) => {
        if (colErr) {
            unlinkPhotoIfExists(saved.relPath);
            logger.error('[mobile-adapter] /me/photo schema', colErr);
            return res.status(500).json({ success: false, message: 'Gagal menyiapkan kolom foto teknisi' });
        }

        db.get(`SELECT id, name, phone, ${photoCol} AS old_photo FROM technicians WHERE id = ?`, [techId], (getErr, techRow) => {
            if (getErr || !techRow) {
                unlinkPhotoIfExists(saved.relPath);
                return res.status(getErr ? 500 : 404).json({
                    success: false,
                    message: getErr ? getErr.message : 'Profil teknisi tidak ditemukan',
                });
            }

            db.run(
                `UPDATE technicians SET ${photoCol} = ? WHERE id = ?`,
                [saved.relPath, techId],
                function (upErr) {
                    if (upErr) {
                        unlinkPhotoIfExists(saved.relPath);
                        logger.error('[mobile-adapter] /me/photo technicians', upErr);
                        return res.status(500).json({ success: false, message: upErr.message || 'Gagal menyimpan foto' });
                    }

                    if (techRow.old_photo && String(techRow.old_photo) !== saved.relPath) {
                        unlinkPhotoIfExists(String(techRow.old_photo));
                    }

                    const variants = phoneVariantsForEmployeeLookup(
                        req.user.phone || req.user.username || techRow.phone || ''
                    );
                    const finishOk = () =>
                        res.json({
                            success: true,
                            message: 'Foto profil berhasil diperbarui',
                            data: { photo_url: buildPhotoUrl(saved.relPath) },
                        });

                    if (!variants.length) return finishOk();

                    const photoTenantId = resolveReqTenantId(req);
                    if (photoTenantId == null) return finishOk();

                    const ph = variants.map(() => '?').join(',');
                    db.get(
                        `SELECT id, foto_path FROM employees
                         WHERE tenant_id = ?
                           AND (status IS NULL OR LOWER(TRIM(status)) = 'aktif')
                           AND TRIM(no_hp) IN (${ph})
                         LIMIT 1`,
                        [photoTenantId, ...variants],
                        (empErr, empRow) => {
                            if (empErr || !empRow || !empRow.id) {
                                if (empErr) {
                                    logger.warn('[mobile-adapter] /me/photo employee lookup:', empErr.message);
                                }
                                return finishOk();
                            }
                            db.run(
                                `UPDATE employees SET foto_path = ?, updated_at = datetime('now','localtime') WHERE id = ?`,
                                [saved.relPath, empRow.id],
                                (empUpErr) => {
                                    if (empUpErr) {
                                        logger.warn('[mobile-adapter] /me/photo employee update:', empUpErr.message);
                                    } else if (empRow.foto_path && String(empRow.foto_path) !== saved.relPath) {
                                        unlinkPhotoIfExists(String(empRow.foto_path));
                                    }
                                    return finishOk();
                                }
                            );
                        }
                    );
                }
            );
        });
    });
});

router.put('/me', verifyToken, requireTechnician, denyAreaManagerTechnicianProfile, (req, res) => {
    const techId = parseTechnicianId(req);
    if (!techId) {
        return res.status(400).json({ success: false, message: 'ID teknisi tidak valid' });
    }
    const body = req.body || {};
    const name = body.name != null ? String(body.name).trim() : '';
    const phone = body.phone != null ? String(body.phone).trim() : '';
    const email = body.email != null ? String(body.email).trim() : '';
    const address = body.address != null ? String(body.address).trim() : '';

    if (!name) {
        return res.status(400).json({ success: false, message: 'Nama wajib diisi' });
    }
    if (!phone) {
        return res.status(400).json({ success: false, message: 'Nomor HP wajib diisi' });
    }

    db.all('PRAGMA table_info(technicians)', [], (techColsErr, techColsRows) => {
        if (techColsErr || !Array.isArray(techColsRows)) {
            logger.error('[mobile-adapter] /me PUT technician schema failed', techColsErr);
            return res.status(500).json({ success: false, message: 'Gagal membaca schema teknisi' });
        }
        const techCols = new Set(techColsRows.map((c) => String(c.name || '').toLowerCase()));
        const techSets = [];
        const techVals = [];
        if (techCols.has('name')) {
            techSets.push('name = ?');
            techVals.push(name);
        }
        if (techCols.has('phone')) {
            techSets.push('phone = ?');
            techVals.push(phone);
        }
        if (techCols.has('email')) {
            techSets.push('email = ?');
            techVals.push(email || null);
        }
        if (techCols.has('notes')) {
            techSets.push('notes = ?');
            techVals.push(address || null);
        }
        if (!techSets.length) {
            return res.status(500).json({ success: false, message: 'Kolom profil teknisi tidak ditemukan' });
        }

        const techUpdateSql = `UPDATE technicians SET ${techSets.join(', ')} WHERE id = ?`;
        techVals.push(techId);
        db.run(techUpdateSql, techVals, function (err) {
            if (err) {
                const msg = err && err.message ? String(err.message) : '';
                if (msg.includes('UNIQUE') && msg.toLowerCase().includes('phone')) {
                    return res.status(400).json({ success: false, message: 'Nomor HP sudah dipakai teknisi lain' });
                }
                logger.error('[mobile-adapter] /me PUT', err);
                return res.status(500).json({ success: false, message: err.message || 'Gagal menyimpan profil' });
            }
            if (this.changes === 0) {
                return res.status(404).json({ success: false, message: 'Profil teknisi tidak ditemukan' });
            }
            // Sinkronkan juga data karyawan (employees) agar form teknisi konsisten
            // dengan sumber data karyawan yang dipakai sistem absensi.
            const variants = phoneVariantsForEmployeeLookup(req.user.phone || req.user.username || '');
            const putTenantId = resolveReqTenantId(req);
            if (!variants.length || putTenantId == null) {
                return res.json({ success: true, message: 'Profil berhasil diperbarui' });
            }
            const ph = variants.map(() => '?').join(',');
            const selectSql =
                `SELECT id FROM employees WHERE tenant_id = ? AND (status IS NULL OR LOWER(TRIM(status)) = 'aktif') AND TRIM(no_hp) IN (${ph}) LIMIT 1`;
            db.get(selectSql, [putTenantId, ...variants], (empErr, empRow) => {
                if (empErr || !empRow || !empRow.id) {
                    if (empErr) {
                        logger.warn('[mobile-adapter] /me PUT employee lookup failed:', empErr.message);
                    }
                    return res.json({ success: true, message: 'Profil berhasil diperbarui' });
                }
                db.all('PRAGMA table_info(employees)', [], (colErr, colRows) => {
                    if (colErr || !Array.isArray(colRows)) {
                        if (colErr) {
                            logger.warn('[mobile-adapter] /me PUT employee schema failed:', colErr.message);
                        }
                        return res.json({ success: true, message: 'Profil berhasil diperbarui' });
                    }
                    const cols = new Set(colRows.map((c) => String(c.name || '').toLowerCase()));
                    const sets = [];
                    const vals = [];
                    if (cols.has('name')) {
                        sets.push('name = ?');
                        vals.push(name);
                    }
                    if (cols.has('no_hp')) {
                        sets.push('no_hp = ?');
                        vals.push(phone);
                    }
                    if (cols.has('email')) {
                        sets.push('email = ?');
                        vals.push(email || null);
                    }
                    if (cols.has('address')) {
                        sets.push('address = ?');
                        vals.push(address || null);
                    } else if (cols.has('alamat')) {
                        sets.push('alamat = ?');
                        vals.push(address || null);
                    }
                    if (!sets.length) {
                        return res.json({ success: true, message: 'Profil berhasil diperbarui' });
                    }
                    const updateSql = `UPDATE employees SET ${sets.join(', ')} WHERE id = ?`;
                    vals.push(empRow.id);
                    db.run(updateSql, vals, (upErr) => {
                        if (upErr) {
                            logger.warn('[mobile-adapter] /me PUT employee update failed:', upErr.message);
                        }
                        return res.json({ success: true, message: 'Profil berhasil diperbarui' });
                    });
                });
            });
        });
    });
});

// --- Absensi teknisi (employees.no_hp = nomor login JWT) ---
function sendAttendanceStatusPayload(res, empRow, row, today) {
    const shiftOutTime = empRow && empRow.check_out_time;
    const shiftPayload = empRow
        ? {
              shift_name: empRow.shift_name || null,
              check_in_time: empRow.check_in_time || null,
              check_out_time: shiftOutTime || null,
              check_out_time_label: formatShiftTimeLabel(shiftOutTime)
          }
        : null;

    if (!row) {
        return res.json({
            success: true,
            data: null,
            employee_matched: true,
            date: today,
            shift: shiftPayload
        });
    }

    const lateFromMarker = (() => {
        const m = String(row.notes || '').match(/\[LATE_MINUTES:(\d+)\]/);
        return m ? parseInt(m[1], 10) : 0;
    })();
    const lateFromShift = calculateLateMinutes(row.check_in, empRow && empRow.check_in_time);
    const lateMinutes = lateFromMarker > 0 ? lateFromMarker : lateFromShift;
    const lateNotice = lateMinutes > 0 ? `Anda terlambat ${lateMinutes} menit` : null;
    const autoApplied = /\[AUTO_CHECKOUT\]/i.test(String(row.notes || ''));
    const autoNotice = autoApplied
        ? `Pulang otomatis dicatat (lewat jam shift +${AUTO_CHECKOUT_GRACE_MINUTES} menit).`
        : null;
    const attendanceNotice = autoNotice || lateNotice;

    return res.json({
        success: true,
        employee_matched: true,
        date: row.date,
        attendance_notice: attendanceNotice,
        shift: shiftPayload,
        auto_check_out_applied: autoApplied,
        data: {
            check_in: row.check_in,
            check_out: row.check_out,
            status: row.status,
            notes: row.notes,
            late_minutes: lateMinutes,
            late_notice: lateNotice,
            auto_check_out: autoApplied
        }
    });
}

router.get('/admin/attendance/today', verifyToken, requireAdmin, (req, res) => {
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const today = jakartaAttendanceTodayYmd();
    const query = `
        SELECT
            e.id,
            e.nama_lengkap,
            e.nik,
            a.status AS attendance_status,
            a.check_in,
            a.check_out
        FROM employees e
        LEFT JOIN employee_attendance a
            ON a.employee_id = e.id
            AND a.date = ?
            AND a.tenant_id = e.tenant_id
        WHERE e.tenant_id = ?
          AND (e.status IS NULL OR LOWER(TRIM(e.status)) = 'aktif')
        ORDER BY e.nama_lengkap ASC
    `;

    db.all(query, [today, tenantId], (err, rows) => {
        if (err) {
            logger.error('[mobile-adapter] admin/attendance/today', err);
            return res.status(500).json({ success: false, message: err.message });
        }

        const employees = (Array.isArray(rows) ? rows : []).map((row) => {
            const checkIn = row.check_in || null;
            const checkOut = row.check_out || null;
            const rawStatus = String(row.attendance_status || '').trim().toLowerCase();
            const isPresent = Boolean(checkIn) || rawStatus === 'hadir';
            return {
                id: row.id,
                name: row.nama_lengkap || 'Tanpa nama',
                nik: row.nik || null,
                status: isPresent ? 'masuk' : 'alpa',
                check_in: checkIn,
                check_out: checkOut
            };
        });

        const totalEmployees = employees.length;
        const present = employees.filter((item) => item.status === 'masuk').length;

        return res.json({
            success: true,
            data: {
                date: today,
                summary: {
                    total_employees: totalEmployees,
                    present,
                    absent: Math.max(0, totalEmployees - present)
                },
                employees
            }
        });
    });
});

/**
 * Rekap per kategori dari SELURUH transaksi periode (daftar di aplikasi dipotong).
 * Aturan kategori pemasukan sama dengan aplikasi: `category` → invoice ("Pembayaran tagihan")
 * → gateway "Pendapatan - X" → "Lainnya".
 */
function mobileFinanceCategorySummary(items, pickCategory) {
    const byCategory = new Map();
    let total = 0;
    for (const item of items || []) {
        const amount = mobileFinanceNumber(item.amount);
        const category = pickCategory(item) || 'Lainnya';
        const row = byCategory.get(category) || { category, total: 0, count: 0 };
        row.total += amount;
        row.count += 1;
        byCategory.set(category, row);
        total += amount;
    }
    const categories = [...byCategory.values()].sort((a, b) => b.total - a.total);
    return { total, count: (items || []).length, categories };
}

function mobileIncomeCategory(item) {
    const category = String(item.category || '').trim();
    if (category) return category;
    if (String(item.invoice_number || '').trim()) return 'Pembayaran tagihan';
    const gateway = String(item.gateway_name || '').trim();
    const m = gateway.match(/^pendapatan\s*-\s*(.+)$/i);
    if (m && m[1].trim()) return m[1].trim();
    return 'Lainnya';
}

router.get('/admin/finance/overview', verifyToken, requireAdmin, async (req, res) => {
    try {
        const period = mobileFinancePeriod(req.query);
        const liteLimit = Math.min(
            80,
            Math.max(10, parseInt(String(req.query.limit || '30'), 10) || 30)
        );
        const paymentFilters = {
            month: String(period.month),
            year: String(period.year),
            from: period.startDate,
            to: period.endDate,
            collector_id: req.query.collector_id || '',
            q: req.query.q || '',
            limit: liteLimit,
            tenantId: resolveReqTenantId(req),
            // Baca daftar mobile: skip repair remittance yang berat + query ringan.
            skipRemittanceEnsure: true,
            fast: true,
            lite: true
        };

        // sections=payments|options|remittance|income|expenses|report|all
        const sectionsRaw = String(req.query.sections || 'all').toLowerCase();
        const wantAll = !sectionsRaw || sectionsRaw === 'all';
        const wantSet = new Set(
            sectionsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        );
        const need = (name) => wantAll || wantSet.has(name);
        const useFastPayments = !wantAll || String(req.query.fast || '') === '1';

        const amAreas = getMobileAreaManagerAreaIds(req);
        if (amAreas !== null) {
            paymentFilters.area_ids = amAreas;
            paymentFilters.collector_id = '';
            const [payments, paymentSummary] = await Promise.all([
                billingManager.getAllPaymentsHistory(paymentFilters),
                billingManager.getAllPaymentsHistorySummaryFast(paymentFilters)
            ]);
            return res.json({
                success: true,
                data: {
                    period,
                    scope: 'area',
                    sections: ['payments', 'options'],
                    payments: { summary: paymentSummary || {}, items: payments || [] },
                    remittance: { summary: {}, collectors: [], receipts: [] },
                    income: { total: 0, items: [] },
                    expenses: { total: 0, items: [] },
                    financial_report: { summary: {}, transactions: [], profit_loss: null },
                    options: {
                        payment_methods: MOBILE_FINANCE_PAYMENT_METHODS,
                        income_categories: [],
                        expense_categories: []
                    }
                }
            });
        }

        const tenantId = resolveReqTenantId(req);
        const jobs = [];
        const keys = [];

        if (need('payments')) {
            keys.push('payments', 'paymentSummary');
            jobs.push(
                billingManager.getAllPaymentsHistory(paymentFilters),
                useFastPayments
                    ? billingManager.getAllPaymentsHistorySummaryFast(paymentFilters)
                    : billingManager.getAllPaymentsHistorySummary(paymentFilters)
            );
        }
        if (need('remittance')) {
            keys.push('collectorsPending', 'collectorReport', 'remittances');
            jobs.push(
                billingManager.getCollectorsWithPendingAmounts(period.month, period.year, { tenantId }),
                billingManager.getCollectorReportsAreaRowsAndSummary(period.month, period.year, null, { tenantId }),
                billingManager.getCollectorRemittanceReceipts(30)
            );
        }
        if (need('income') || need('expenses') || need('report')) {
            if (need('income') || need('report')) {
                keys.push('incomes');
                jobs.push(billingManager.getIncomes(period.startDate, period.endDate));
            }
            if (need('expenses') || need('report')) {
                keys.push('expenses');
                jobs.push(billingManager.getExpenses(period.startDate, period.endDate));
            }
            if (need('report')) {
                keys.push('financialData');
                jobs.push(
                    billingManager.getFinancialReport(
                        period.startDate,
                        period.endDate,
                        req.query.type || 'all'
                    )
                );
            }
        }
        if (need('options')) {
            keys.push('incomeCategories', 'expenseCategories');
            jobs.push(
                mobileFinanceCategories('income'),
                mobileFinanceCategories('expense')
            );
        }

        const results = await Promise.all(jobs);
        const bag = Object.create(null);
        keys.forEach((k, i) => {
            bag[k] = results[i];
        });

        const payments = bag.payments || [];
        const paymentSummary = bag.paymentSummary || {};
        const collectorsPending = bag.collectorsPending || [];
        const collectorReport = bag.collectorReport || { rows: [], summary: {} };
        const remittances = bag.remittances || [];
        const incomes = bag.incomes || [];
        const expenses = bag.expenses || [];
        const financialData = bag.financialData || null;
        const incomeCategories = bag.incomeCategories || [];
        const expenseCategories = bag.expenseCategories || [];

        const reportById = new Map((collectorReport.rows || []).map((row) => [row.id, row]));
        const collectors = (collectorsPending || []).map((collector) => ({
            ...collector,
            ...(reportById.get(collector.id) || {})
        }));
        const totalIncomeManual = (incomes || []).reduce((sum, item) => sum + mobileFinanceNumber(item.amount), 0);
        const totalExpenseManual = (expenses || []).reduce((sum, item) => sum + mobileFinanceNumber(item.amount), 0);
        const allTransactions = Array.isArray(financialData && financialData.transactions)
            ? financialData.transactions
            : [];
        const categorySummary = {
            income: mobileFinanceCategorySummary(
                allTransactions.filter((t) => t.type === 'income'),
                mobileIncomeCategory
            ),
            expense: mobileFinanceCategorySummary(
                expenses || [],
                (item) => String(item.category || '').trim()
            )
        };

        const data = {
            period,
            sections: wantAll ? ['all'] : Array.from(wantSet)
        };
        if (need('payments')) {
            data.payments = {
                summary: paymentSummary || {},
                items: payments || []
            };
        }
        if (need('remittance')) {
            data.remittance = {
                summary: collectorReport.summary || {},
                collectors,
                receipts: remittances || []
            };
        }
        if (need('income') || need('report')) {
            data.income = {
                total: totalIncomeManual,
                items: incomes || []
            };
        }
        if (need('expenses') || need('report')) {
            data.expenses = {
                total: totalExpenseManual,
                items: expenses || []
            };
        }
        if (need('report')) {
            data.financial_report = {
                summary: (financialData && financialData.summary) || {},
                transactions: allTransactions.slice(0, 80),
                transactions_total: allTransactions.length,
                category_summary: categorySummary,
                profit_loss: (financialData && financialData.profitLossData) || null
            };
        }
        if (need('options')) {
            data.options = {
                payment_methods: MOBILE_FINANCE_PAYMENT_METHODS,
                income_categories: incomeCategories || [],
                expense_categories: expenseCategories || []
            };
        }

        res.json({ success: true, data });
    } catch (error) {
        logger.error('[mobile-adapter] admin/finance/overview:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat menu keuangan' });
    }
});

/**
 * Batalkan satu pembayaran (Keuangan → Riwayat Pembayaran). Aturan sama dengan web
 * POST /admin/billing/api/payments/:id/cancel: password konfirmasi admin tenant.
 * Manager Area hanya untuk pelanggan di wilayahnya.
 */
router.post('/admin/finance/payments/:paymentId/cancel', verifyToken, requireAdmin, async (req, res) => {
    const paymentId = parseInt(String(req.params.paymentId), 10);
    if (!Number.isFinite(paymentId) || paymentId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pembayaran tidak valid' });
    }
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const password = String(body.password ?? body.confirm_password ?? '');
    const reason = String(body.reason || '').trim().slice(0, 300);
    if (!password.trim()) {
        return res.status(400).json({ success: false, message: 'Password konfirmasi wajib diisi.' });
    }
    try {
        const { verifySuperAdminPassword } = require('../../utils/adminPassword');
        if (!(await verifySuperAdminPassword(password, req))) {
            return res.status(403).json({
                success: false,
                message: 'Password admin salah. Gunakan password login panel admin tenant ini.'
            });
        }

        const payment = await new Promise((resolve, reject) => {
            db.get(
                `SELECT p.id, p.amount, p.invoice_id, i.invoice_number, i.customer_id, c.name AS customer_name
                 FROM payments p
                 JOIN invoices i ON i.id = p.invoice_id
                 LEFT JOIN customers c ON c.id = i.customer_id
                 WHERE p.id = ? AND p.tenant_id = ?`,
                [paymentId, tenantId],
                (err, row) => (err ? reject(err) : resolve(row || null))
            );
        });
        if (!payment) {
            return res.status(404).json({ success: false, message: 'Pembayaran tidak ditemukan di tenant ini' });
        }
        if (isAreaManagerReq(req)) {
            const inScope = payment.customer_id != null
                && (await assertMobileAreaManagerCustomer(req, payment.customer_id));
            if (!inScope) {
                return res.status(403).json({ success: false, message: 'Pembayaran di luar wilayah Anda' });
            }
        }

        const result = await billingManager.cancelPaymentById(paymentId);
        let message = result.invoice_reverted_unpaid
            ? 'Pembayaran dibatalkan. Tagihan kembali belum lunas.'
            : 'Pembayaran dibatalkan.';
        if ((result.remittance_receipts_removed || 0) > 0) {
            message += ' Riwayat setoran transfer kantor ikut dihapus.';
        }

        try {
            const { logActivity, getClientIp } = require('../../config/activityLogger');
            const actor = isAreaManagerReq(req)
                ? `Manager Area ${(req.user && req.user.name) || ''}`.trim()
                : (req.user && (req.user.username || req.user.name)) || 'admin';
            await logActivity({
                userType: isAreaManagerReq(req) ? 'area_manager' : 'admin',
                userId: actor,
                action: 'payment_cancel',
                description: `Batalkan pembayaran #${paymentId} (${payment.invoice_number || 'invoice ' + payment.invoice_id}, ${payment.customer_name || '-'}) via aplikasi${reason ? ` — ${reason}` : ''}`,
                ipAddress: getClientIp(req),
                metadata: { source: 'mobile', payment_id: paymentId, amount: payment.amount, reason: reason || null },
                tenantId
            });
        } catch (logErr) {
            logger.warn('[mobile-adapter] payment cancel log:', logErr.message);
        }

        return res.json({ success: true, message, ...result });
    } catch (error) {
        logger.error('[mobile-adapter] admin/finance/payments/:id/cancel:', error);
        return res.status(400).json({ success: false, message: error.message || 'Gagal membatalkan pembayaran' });
    }
});

router.post('/admin/finance/remittance', verifyToken, requireAdmin, denyAreaManager, async (req, res) => {
    try {
        const { collector_id, amount, remittance_amount, payment_method, notes, remittance_date } = req.body || {};
        const result = await billingManager.recordCollectorRemittance({
            collector_id,
            amount: parseFloat(amount != null ? amount : remittance_amount),
            payment_method,
            notes: notes || '',
            remittance_date: remittance_date || new Date().toISOString()
        });
        res.json({ success: true, message: 'Setoran berhasil diterima', data: result });
    } catch (error) {
        const msg = error && error.message ? error.message : String(error);
        logger.error('[mobile-adapter] admin/finance/remittance:', error);
        const isBusinessError =
            msg.includes('melebihi') ||
            msg.includes('Tidak ada sisa') ||
            msg.includes('tidak valid') ||
            msg.includes('Alokasi');
        res.status(isBusinessError ? 400 : 500).json({
            success: false,
            message: isBusinessError ? msg : 'Gagal menerima setoran'
        });
    }
});

router.post('/admin/finance/income', verifyToken, requireAdmin, denyAreaManager, async (req, res) => {
    try {
        const { description, amount, category, income_date, payment_method, notes } = req.body || {};
        if (!description || !amount || !category || !income_date) {
            return res.status(400).json({ success: false, message: 'Semua field wajib diisi' });
        }
        const income = await billingManager.addIncome({
            description,
            amount: parseFloat(amount),
            category,
            income_date,
            payment_method: payment_method || '',
            notes: notes || ''
        });
        res.json({ success: true, message: 'Pemasukan berhasil ditambahkan', data: income });
    } catch (error) {
        logger.error('[mobile-adapter] admin/finance/income:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal menambah pemasukan' });
    }
});

router.post('/admin/finance/expenses', verifyToken, requireAdmin, denyAreaManager, async (req, res) => {
    try {
        const { amount, category, account_expenses, expense_date, payment_method, notes } = req.body || {};
        if (!amount || !category || !expense_date) {
            return res.status(400).json({ success: false, message: 'Semua field wajib diisi' });
        }
        const expense = await billingManager.addExpense({
            amount: parseFloat(amount),
            category,
            account_expenses: account_expenses || null,
            expense_date,
            payment_method: payment_method || '',
            notes: notes || ''
        });
        res.json({ success: true, message: 'Pengeluaran berhasil ditambahkan', data: expense });
    } catch (error) {
        logger.error('[mobile-adapter] admin/finance/expenses:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal menambah pengeluaran' });
    }
});

router.get('/attendance/status', verifyToken, requireTechnician, (req, res) => {
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const variants = phoneVariantsForEmployeeLookup(req.user.phone || req.user.username || '');
    if (!variants.length) {
        return res.json({ success: true, data: null, employee_matched: false });
    }
    const ph = variants.map(() => '?').join(',');
    db.get(
        `SELECT e.id, e.shift_id, s.shift_name, s.check_in_time, s.check_out_time
         FROM employees e
         LEFT JOIN attendance_shifts s ON e.shift_id = s.id AND s.tenant_id = e.tenant_id
         WHERE e.tenant_id = ?
           AND (e.status IS NULL OR LOWER(TRIM(e.status)) = 'aktif')
           AND TRIM(e.no_hp) IN (${ph})
         LIMIT 1`,
        [tenantId, ...variants],
        (empErr, empRow) => {
            if (empErr) {
                logger.error('[mobile-adapter] attendance/status employee', empErr);
                return res.status(500).json({ success: false, message: empErr.message });
            }
            const eid = empRow && empRow.id != null ? parseInt(empRow.id, 10) : NaN;
            if (!Number.isFinite(eid) || eid <= 0) {
                return res.json({ success: true, data: null, employee_matched: false });
            }
            const today = jakartaAttendanceTodayYmd();
            db.get(
                'SELECT id, date, check_in, check_out, status, notes FROM employee_attendance WHERE employee_id = ? AND date = ? AND tenant_id = ?',
                [eid, today, tenantId],
                (aErr, row) => {
                    if (aErr) {
                        logger.error('[mobile-adapter] attendance/status', aErr);
                        return res.status(500).json({ success: false, message: aErr.message });
                    }
                    if (!row) {
                        return sendAttendanceStatusPayload(res, empRow, null, today);
                    }
                    const shiftOut = empRow && empRow.check_out_time;
                    if (!shouldAutoCheckOutNow(row, shiftOut)) {
                        return sendAttendanceStatusPayload(res, empRow, row, today);
                    }
                    performAutoCheckOut(row.id, row.notes, (coErr, ts) => {
                        if (coErr) {
                            logger.error('[mobile-adapter] attendance auto check_out', coErr);
                            return sendAttendanceStatusPayload(res, empRow, row, today);
                        }
                        logger.info('[mobile-adapter] attendance auto check_out ok', {
                            attendance_id: row.id,
                            check_out: ts
                        });
                        const updated = {
                            ...row,
                            check_out: ts,
                            notes: row.notes
                                ? `${row.notes} | [AUTO_CHECKOUT] Pulang otomatis (lewat jam shift +10 menit)`
                                : '[AUTO_CHECKOUT] Pulang otomatis (lewat jam shift +10 menit)'
                        };
                        return sendAttendanceStatusPayload(res, empRow, updated, today);
                    });
                }
            );
        }
    );
});

router.post('/attendance', verifyToken, requireTechnician, (req, res) => {
    const body = req.body || {};
    const type = String(body.type || '').toLowerCase();
    if (!['check_in', 'check_out'].includes(type)) {
        return res.status(400).json({ success: false, message: 'Tipe tidak valid' });
    }
    const lat = body.location && body.location.latitude != null ? Number(body.location.latitude) : NaN;
    const lng = body.location && body.location.longitude != null ? Number(body.location.longitude) : NaN;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return res.status(400).json({ success: false, message: 'Koordinat lokasi wajib' });
    }
    const mode = String(body.check_in_mode || '').toLowerCase();
    const qrValue = body.qr_value != null ? String(body.qr_value).trim() : '';
    const photoB64 = body.photo_base64 != null ? String(body.photo_base64).trim() : '';

    if (type === 'check_in') {
        if (mode !== 'selfie' && mode !== 'qr') {
            return res.status(400).json({ success: false, message: 'Mode absensi wajib: selfie atau qr' });
        }
        if (mode === 'selfie' && !photoB64) {
            return res.status(400).json({ success: false, message: 'Foto selfie wajib' });
        }
        if (mode === 'qr' && !qrValue) {
            return res.status(400).json({ success: false, message: 'Data QR wajib' });
        }
    }

    const variants = phoneVariantsForEmployeeLookup(req.user.phone || req.user.username || '');
    if (!variants.length) {
        return res.status(400).json({
            success: false,
            message: 'Nomor HP teknisi tidak cocok dengan data karyawan (employees.no_hp). Hubungi admin.'
        });
    }
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const ph = variants.map(() => '?').join(',');
    db.get(
        `SELECT e.id, e.shift_id, s.shift_name, s.check_in_time, s.check_out_time
         FROM employees e
         LEFT JOIN attendance_shifts s ON e.shift_id = s.id AND s.tenant_id = e.tenant_id
         WHERE e.tenant_id = ?
           AND (e.status IS NULL OR LOWER(TRIM(e.status)) = 'aktif')
           AND TRIM(e.no_hp) IN (${ph})
         LIMIT 1`,
        [tenantId, ...variants],
        (empErr, empRow) => {
            if (empErr) {
                logger.error('[mobile-adapter] attendance employee', empErr);
                return res.status(500).json({ success: false, message: empErr.message });
            }
            const eid = empRow && empRow.id != null ? parseInt(empRow.id, 10) : NaN;
            if (!Number.isFinite(eid) || eid <= 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Karyawan tidak ditemukan. Pastikan no_hp di data karyawan sama dengan nomor login teknisi.'
                });
            }
            const today = jakartaAttendanceTodayYmd();
            const ts = getLocalTimestamp();
            const noteBase = `[MOBILE] ${type} lat:${lat.toFixed(5)} lng:${lng.toFixed(5)}`;
            logger.info('[mobile-adapter] attendance request', {
                type,
                employee_id: eid,
                tenant_id: tenantId,
                date: today,
                mode: type === 'check_in' ? mode : null,
                photo_len: photoB64.length,
                qr_len: qrValue.length
            });

            db.get(
                'SELECT id, check_in, check_out, notes FROM employee_attendance WHERE employee_id = ? AND date = ? AND tenant_id = ?',
                [eid, today, tenantId],
                (rowErr, row) => {
                    if (rowErr) {
                        logger.error('[mobile-adapter] attendance row', rowErr);
                        return res.status(500).json({ success: false, message: rowErr.message });
                    }

                    if (type === 'check_in') {
                        if (row && row.check_in) {
                            return res.status(400).json({ success: false, message: 'Sudah masuk hari ini' });
                        }
                        return db.get(
                            'SELECT * FROM attendance_settings WHERE tenant_id = ? ORDER BY id DESC LIMIT 1',
                            [tenantId],
                            (cfgErr, cfg) => {
                                if (cfgErr) {
                                    logger.error('[mobile-adapter] attendance gps-config', cfgErr);
                                    return res.status(500).json({ success: false, message: cfgErr.message });
                                }

                                const lockGpsEnabled = Number(cfg && cfg.lock_gps_enabled) === 1;
                                const radiusMeters = Math.max(1, parseInt(cfg && cfg.lock_gps_radius_meters, 10) || 100);

                                const continueCheckIn = (gpsMeta) => {
                                    const lateMinutes = calculateLateMinutes(ts, empRow && empRow.check_in_time);
                                    const lateNotice = lateMinutes > 0
                                        ? `Anda terlambat ${lateMinutes} menit`
                                        : '';
                                    const extra =
                                        mode === 'qr'
                                            ? ` | qr:${qrValue.slice(0, 240)}`
                                            : ` | selfie_bytes:${photoB64 ? photoB64.length : 0}`;
                                    const lateMeta = lateMinutes > 0 ? ` | [LATE_MINUTES:${lateMinutes}] ${lateNotice}` : '';
                                    const gpsInfo = gpsMeta
                                        ? ` | [GPS_LOCK] branch:${gpsMeta.branch_name} distance:${Math.round(gpsMeta.distance_m)}m radius:${gpsMeta.radius_m}m`
                                        : '';
                                    const notes = `${noteBase}${extra}${lateMeta}${gpsInfo}`;
                                    if (row && row.id) {
                                        return db.run(
                                            `UPDATE employee_attendance SET status = 'hadir', check_in = ?, check_out = NULL, notes = ?, updated_at = datetime('now','localtime') WHERE id = ? AND tenant_id = ?`,
                                            [ts, notes, row.id, tenantId],
                                            function (upErr) {
                                                if (upErr) {
                                                    logger.error('[mobile-adapter] attendance check_in update', upErr);
                                                    return res.status(500).json({ success: false, message: upErr.message });
                                                }
                                                logger.info('[mobile-adapter] attendance check_in ok', { attendance_id: row.id });
                                                const checkInMessage = lateMinutes > 0 ? `Masuk berhasil. ${lateNotice}` : 'Masuk berhasil';
                                                return res.json({
                                                    success: true,
                                                    message: checkInMessage,
                                                    check_in: ts,
                                                    late_minutes: lateMinutes,
                                                    late_notice: lateNotice || null
                                                });
                                            }
                                        );
                                    }
                                    return db.run(
                                        `INSERT INTO employee_attendance (employee_id, date, status, check_in, check_out, notes, tenant_id) VALUES (?, ?, 'hadir', ?, NULL, ?, ?)`,
                                        [eid, today, ts, notes, tenantId],
                                        function (insErr) {
                                            if (insErr) {
                                                logger.error('[mobile-adapter] attendance check_in insert', insErr);
                                                return res.status(500).json({ success: false, message: insErr.message });
                                            }
                                            logger.info('[mobile-adapter] attendance check_in ok', { attendance_id: this.lastID });
                                            const checkInMessage = lateMinutes > 0 ? `Masuk berhasil. ${lateNotice}` : 'Masuk berhasil';
                                            return res.json({
                                                success: true,
                                                message: checkInMessage,
                                                check_in: ts,
                                                late_minutes: lateMinutes,
                                                late_notice: lateNotice || null
                                            });
                                        }
                                    );
                                };

                                if (!lockGpsEnabled) {
                                    return continueCheckIn(null);
                                }

                                db.all(
                                    'SELECT id, branch_name, latitude, longitude FROM attendance_branches WHERE tenant_id = ? ORDER BY id ASC',
                                    [tenantId],
                                    (brErr, branches) => {
                                        if (brErr) {
                                            logger.error('[mobile-adapter] attendance branches', brErr);
                                            return res.status(500).json({ success: false, message: brErr.message });
                                        }
                                        const rows = Array.isArray(branches) ? branches : [];
                                        if (!rows.length) {
                                            return res.status(400).json({
                                                success: false,
                                                message: 'Lock GPS aktif, tetapi data branch absensi belum ada. Hubungi admin.'
                                            });
                                        }

                                        let targetBranch = null;
                                        if (mode === 'qr') {
                                            const qrPayload = parseAttendanceBranchQrPayload(qrValue);
                                            if (!qrPayload) {
                                                return res.status(400).json({
                                                    success: false,
                                                    message: 'QR absensi tidak valid untuk branch.'
                                                });
                                            }
                                            if (qrPayload.id) {
                                                targetBranch = rows.find((b) => Number(b.id) === Number(qrPayload.id)) || null;
                                            }
                                            if (!targetBranch && Number.isFinite(qrPayload.latitude) && Number.isFinite(qrPayload.longitude)) {
                                                targetBranch = {
                                                    id: qrPayload.id || null,
                                                    branch_name: qrPayload.branch_name || 'Branch QR',
                                                    latitude: qrPayload.latitude,
                                                    longitude: qrPayload.longitude
                                                };
                                            }
                                            if (!targetBranch) {
                                                return res.status(400).json({
                                                    success: false,
                                                    message: 'QR branch tidak dikenali di data branch absensi.'
                                                });
                                            }
                                        } else {
                                            let nearest = null;
                                            rows.forEach((b) => {
                                                const bLat = Number(b.latitude);
                                                const bLng = Number(b.longitude);
                                                if (!Number.isFinite(bLat) || !Number.isFinite(bLng)) return;
                                                const d = haversineMeters(lat, lng, bLat, bLng);
                                                if (!nearest || d < nearest.distance_m) {
                                                    nearest = { branch: b, distance_m: d };
                                                }
                                            });
                                            if (!nearest) {
                                                return res.status(400).json({
                                                    success: false,
                                                    message: 'Koordinat branch absensi tidak valid. Hubungi admin.'
                                                });
                                            }
                                            targetBranch = nearest.branch;
                                        }

                                        const targetLat = Number(targetBranch.latitude);
                                        const targetLng = Number(targetBranch.longitude);
                                        const distanceM = haversineMeters(lat, lng, targetLat, targetLng);
                                        if (distanceM > radiusMeters) {
                                            const roundedDistance = Math.round(distanceM);
                                            const needCloserMeters = Math.max(0, roundedDistance - radiusMeters);
                                            return res.status(400).json({
                                                success: false,
                                                code: 'ATTENDANCE_OUT_OF_RADIUS',
                                                message: `Anda berada di luar radius absensi branch ${targetBranch.branch_name} (jarak ${roundedDistance}m, batas ${radiusMeters}m).`,
                                                details: {
                                                    branch_id: targetBranch.id || null,
                                                    branch_name: targetBranch.branch_name || 'Branch',
                                                    distance_m: roundedDistance,
                                                    radius_m: radiusMeters,
                                                    need_closer_m: needCloserMeters
                                                }
                                            });
                                        }

                                        return continueCheckIn({
                                            branch_id: targetBranch.id || null,
                                            branch_name: targetBranch.branch_name || 'Branch',
                                            distance_m: distanceM,
                                            radius_m: radiusMeters
                                        });
                                    }
                                );
                            }
                        );
                    }

                    if (!row || !row.check_in) {
                        return res.status(400).json({ success: false, message: 'Belum masuk hari ini' });
                    }
                    if (row.check_out) {
                        return res.status(400).json({ success: false, message: 'Sudah pulang hari ini' });
                    }
                    const outNotes = row.notes ? `${row.notes} | ${noteBase}` : noteBase;
                    return db.run(
                        `UPDATE employee_attendance SET check_out = ?, notes = ?, updated_at = datetime('now','localtime') WHERE id = ? AND tenant_id = ?`,
                        [ts, outNotes, row.id, tenantId],
                        function (coErr) {
                            if (coErr) {
                                logger.error('[mobile-adapter] attendance check_out', coErr);
                                return res.status(500).json({ success: false, message: coErr.message });
                            }
                            logger.info('[mobile-adapter] attendance check_out ok', { attendance_id: row.id });
                            return res.json({ success: true, message: 'Pulang berhasil', check_out: ts });
                        }
                    );
                }
            );
        }
    );
});

/** Izin/cuti dari app teknisi → `employee_leave_requests` (pending), tampil di admin /employees/leave-requests */
router.post('/leave-request', verifyToken, requireTechnician, (req, res) => {
    const body = req.body || {};
    const requestType = String(body.request_type || '').toLowerCase() === 'cuti' ? 'cuti' : 'izin';
    const startDate = body.start_date != null ? String(body.start_date).trim().slice(0, 10) : '';
    const endDate = body.end_date != null ? String(body.end_date).trim().slice(0, 10) : '';
    const reason = body.reason != null ? String(body.reason).trim() : '';

    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    if (!ymd.test(startDate) || !ymd.test(endDate)) {
        return res.status(400).json({ success: false, message: 'Format tanggal wajib YYYY-MM-DD' });
    }
    if (!reason) {
        return res.status(400).json({ success: false, message: 'Alasan wajib diisi' });
    }
    const t0 = new Date(`${startDate}T00:00:00`);
    const t1 = new Date(`${endDate}T00:00:00`);
    if (Number.isNaN(t0.getTime()) || Number.isNaN(t1.getTime()) || t1 < t0) {
        return res.status(400).json({ success: false, message: 'Rentang tanggal tidak valid' });
    }

    const variants = phoneVariantsForEmployeeLookup(req.user.phone || req.user.username || '');
    if (!variants.length) {
        return res.status(400).json({
            success: false,
            message: 'Nomor HP login tidak cocok dengan data karyawan (employees.no_hp). Hubungi admin.'
        });
    }
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const requestedBy = [req.user.phone, req.user.username].filter(Boolean).join(' / ') || 'mobile';
    const ph = variants.map(() => '?').join(',');
    db.get(
        `SELECT id FROM employees
         WHERE tenant_id = ?
           AND (status IS NULL OR LOWER(TRIM(status)) = 'aktif')
           AND TRIM(no_hp) IN (${ph})
         LIMIT 1`,
        [tenantId, ...variants],
        (empErr, empRow) => {
            if (empErr) {
                logger.error('[mobile-adapter] leave-request employee', empErr);
                return res.status(500).json({ success: false, message: empErr.message });
            }
            const eid = empRow && empRow.id != null ? parseInt(empRow.id, 10) : NaN;
            if (!Number.isFinite(eid) || eid <= 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Karyawan tidak ditemukan. Pastikan no_hp di data karyawan sama dengan nomor login teknisi.'
                });
            }
            const query = `
                INSERT INTO employee_leave_requests (employee_id, request_type, start_date, end_date, reason, requested_by, status, tenant_id)
                VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
            `;
            db.run(
                query,
                [eid, requestType, startDate, endDate, reason, requestedBy, tenantId],
                function (insErr) {
                    if (insErr) {
                        logger.error('[mobile-adapter] leave-request insert', insErr);
                        return res.status(500).json({ success: false, message: insErr.message });
                    }
                    logger.info('[mobile-adapter] leave-request ok', {
                        id: this.lastID,
                        employee_id: eid,
                        tenant_id: tenantId,
                        request_type: requestType,
                        start_date: startDate,
                        end_date: endDate
                    });
                    return res.json({
                        success: true,
                        id: this.lastID,
                        message: 'Permintaan izin/cuti dikirim. Menunggu persetujuan admin.'
                    });
                }
            );
        }
    );
});

/** Riwayat izin/cuti yang sudah diproses admin (30 hari) — tampil di halaman absensi mobile */
router.get('/leave-requests/recent', verifyToken, requireTechnician, (req, res) => {
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const variants = phoneVariantsForEmployeeLookup(req.user.phone || req.user.username || '');
    if (!variants.length) {
        return res.json({ success: true, data: [], employee_matched: false });
    }
    const ph = variants.map(() => '?').join(',');
    db.get(
        `SELECT id FROM employees
         WHERE tenant_id = ?
           AND (status IS NULL OR LOWER(TRIM(status)) = 'aktif')
           AND TRIM(no_hp) IN (${ph})
         LIMIT 1`,
        [tenantId, ...variants],
        (empErr, empRow) => {
            if (empErr) {
                logger.error('[mobile-adapter] leave-requests/recent employee', empErr);
                return res.status(500).json({ success: false, message: empErr.message });
            }
            const eid = empRow && empRow.id != null ? parseInt(empRow.id, 10) : NaN;
            if (!Number.isFinite(eid) || eid <= 0) {
                return res.json({ success: true, data: [], employee_matched: false });
            }
            db.all(
                `SELECT id, request_type, start_date, end_date, reason, status, approved_at, approval_notes, created_at
                 FROM employee_leave_requests
                 WHERE employee_id = ?
                   AND tenant_id = ?
                   AND status IN ('approved', 'rejected')
                   AND datetime(COALESCE(approved_at, updated_at, created_at)) >= datetime('now','localtime', '-30 days')
                 ORDER BY datetime(COALESCE(approved_at, updated_at)) DESC
                 LIMIT 50`,
                [eid, tenantId],
                (qErr, rows) => {
                    if (qErr) {
                        logger.error('[mobile-adapter] leave-requests/recent', qErr);
                        return res.status(500).json({ success: false, message: qErr.message });
                    }
                    res.json({ success: true, employee_matched: true, data: rows || [] });
                }
            );
        }
    );
});

function parseHhMmToMinutes(raw) {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(raw || '').trim());
    if (!m) return null;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

/** Lembur dari app teknisi → `employee_overtime_requests` (pending), tampil di admin /employees/overtime-requests */
router.post('/overtime-request', verifyToken, requireTechnician, (req, res) => {
    const body = req.body || {};
    const overtimeDate = body.overtime_date != null ? String(body.overtime_date).trim().slice(0, 10) : '';
    const startTime = body.start_time != null ? String(body.start_time).trim().slice(0, 5) : '';
    const endTime = body.end_time != null ? String(body.end_time).trim().slice(0, 5) : '';
    const reason = body.reason != null ? String(body.reason).trim() : '';

    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    if (!ymd.test(overtimeDate)) {
        return res.status(400).json({ success: false, message: 'Format tanggal wajib YYYY-MM-DD' });
    }
    const startMin = parseHhMmToMinutes(startTime);
    const endMin = parseHhMmToMinutes(endTime);
    if (startMin == null || endMin == null) {
        return res.status(400).json({ success: false, message: 'Jam mulai/selesai wajib format HH:MM' });
    }
    if (endMin <= startMin) {
        return res.status(400).json({ success: false, message: 'Jam selesai harus setelah jam mulai' });
    }
    if (!reason) {
        return res.status(400).json({ success: false, message: 'Alasan wajib diisi' });
    }
    const durationHours = Math.round(((endMin - startMin) / 60) * 100) / 100;
    if (durationHours <= 0 || durationHours > 24) {
        return res.status(400).json({ success: false, message: 'Durasi lembur tidak valid' });
    }

    const variants = phoneVariantsForEmployeeLookup(req.user.phone || req.user.username || '');
    if (!variants.length) {
        return res.status(400).json({
            success: false,
            message: 'Nomor HP login tidak cocok dengan data karyawan (employees.no_hp). Hubungi admin.'
        });
    }
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const requestedBy = [req.user.phone, req.user.username].filter(Boolean).join(' / ') || 'mobile';
    const ph = variants.map(() => '?').join(',');
    db.get(
        `SELECT id FROM employees
         WHERE tenant_id = ?
           AND (status IS NULL OR LOWER(TRIM(status)) = 'aktif')
           AND TRIM(no_hp) IN (${ph})
         LIMIT 1`,
        [tenantId, ...variants],
        (empErr, empRow) => {
            if (empErr) {
                logger.error('[mobile-adapter] overtime-request employee', empErr);
                return res.status(500).json({ success: false, message: empErr.message });
            }
            const eid = empRow && empRow.id != null ? parseInt(empRow.id, 10) : NaN;
            if (!Number.isFinite(eid) || eid <= 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Karyawan tidak ditemukan. Pastikan no_hp di data karyawan sama dengan nomor login teknisi.'
                });
            }
            const query = `
                INSERT INTO employee_overtime_requests
                    (employee_id, overtime_date, start_time, end_time, duration_hours, reason, requested_by, status, tenant_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
            `;
            db.run(
                query,
                [eid, overtimeDate, startTime, endTime, durationHours, reason, requestedBy, tenantId],
                function (insErr) {
                    if (insErr) {
                        logger.error('[mobile-adapter] overtime-request insert', insErr);
                        return res.status(500).json({ success: false, message: insErr.message });
                    }
                    logger.info('[mobile-adapter] overtime-request ok', {
                        id: this.lastID,
                        employee_id: eid,
                        tenant_id: tenantId,
                        overtime_date: overtimeDate,
                        start_time: startTime,
                        end_time: endTime,
                        duration_hours: durationHours
                    });
                    return res.json({
                        success: true,
                        id: this.lastID,
                        duration_hours: durationHours,
                        message: 'Permintaan lembur dikirim. Menunggu persetujuan admin.'
                    });
                }
            );
        }
    );
});

/** Riwayat lembur yang sudah diproses admin (30 hari) — tampil di halaman absensi mobile */
router.get('/overtime-requests/recent', verifyToken, requireTechnician, (req, res) => {
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const variants = phoneVariantsForEmployeeLookup(req.user.phone || req.user.username || '');
    if (!variants.length) {
        return res.json({ success: true, data: [], employee_matched: false });
    }
    const ph = variants.map(() => '?').join(',');
    db.get(
        `SELECT id FROM employees
         WHERE tenant_id = ?
           AND (status IS NULL OR LOWER(TRIM(status)) = 'aktif')
           AND TRIM(no_hp) IN (${ph})
         LIMIT 1`,
        [tenantId, ...variants],
        (empErr, empRow) => {
            if (empErr) {
                logger.error('[mobile-adapter] overtime-requests/recent employee', empErr);
                return res.status(500).json({ success: false, message: empErr.message });
            }
            const eid = empRow && empRow.id != null ? parseInt(empRow.id, 10) : NaN;
            if (!Number.isFinite(eid) || eid <= 0) {
                return res.json({ success: true, data: [], employee_matched: false });
            }
            db.all(
                `SELECT id, overtime_date, start_time, end_time, duration_hours, reason, status,
                        approved_at, approval_notes, created_at
                 FROM employee_overtime_requests
                 WHERE employee_id = ?
                   AND tenant_id = ?
                   AND status IN ('approved', 'rejected')
                   AND datetime(COALESCE(approved_at, updated_at, created_at)) >= datetime('now','localtime', '-30 days')
                 ORDER BY datetime(COALESCE(approved_at, updated_at)) DESC
                 LIMIT 50`,
                [eid, tenantId],
                (qErr, rows) => {
                    if (qErr) {
                        logger.error('[mobile-adapter] overtime-requests/recent', qErr);
                        return res.status(500).json({ success: false, message: qErr.message });
                    }
                    res.json({ success: true, employee_matched: true, data: rows || [] });
                }
            );
        }
    );
});

// --- Dashboard stats ---
router.get('/dashboard', verifyToken, allowFieldOps, (req, res) => {
    // Capture tenant sync sebelum sqlite callback (ALS tidak ikut ke callback).
    const tenantId = hasTenantContext() ? getTenantId() : (req.tenantId ?? null);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const tid = Number(tenantId);
    const amAreas = getMobileAreaManagerAreaIds(req);
    const areaScope = amAreas !== null ? ` AND ${sqlAreaManagerCustomerScope('customers', amAreas)}` : '';

    const baseSql = `SELECT
            COUNT(*) AS total_customers,
            SUM(CASE WHEN LOWER(status) = 'active' THEN 1 ELSE 0 END) AS active_customers,
            SUM(CASE WHEN LOWER(status) = 'suspended' THEN 1 ELSE 0 END) AS suspended_customers,
            SUM(CASE WHEN LOWER(status) IN ('inactive','register') THEN 1 ELSE 0 END) AS isolated_customers
         FROM customers
         WHERE tenant_id = ?${areaScope}`;

    const sendStats = (row, isolatedOverride) => {
        res.json({
            success: true,
            data: {
                stats: {
                    total_customers: row.total_customers || 0,
                    active_customers: row.active_customers || 0,
                    suspended_customers: row.suspended_customers || 0,
                    isolated_customers:
                        isolatedOverride != null ? isolatedOverride : row.isolated_customers || 0
                }
            }
        });
    };

    db.get(baseSql, [tid], (err, row) => {
        if (err) {
            logger.error('[mobile-adapter] dashboard:', err);
            return res.status(500).json({ success: false, message: err.message });
        }
        const role = req.user && req.user.role;
        const techId = role === 'technician' ? parseTechnicianId(req) : null;
        if (role === 'technician' && techId) {
            const trMatch = sqlTroubleTicketCustomerMatch('cu', 'tr');
            const gangSql = `SELECT COUNT(DISTINCT id) AS n FROM (
                SELECT c.id FROM customers c
                 WHERE LOWER(c.status) = 'isolated' AND c.tenant_id = ?
                UNION
                SELECT cu.id FROM customers cu
                INNER JOIN trouble_reports tr ON ${trMatch}
                WHERE cu.tenant_id = ?
                  AND (
                        tr.assigned_technician_id = ?
                        OR CAST(tr.assigned_technician_id AS TEXT) = ?
                        OR IFNULL(TRIM(CAST(tr.assigned_technician_id AS TEXT)), '') IN ('', '0')
                      )
                  AND LOWER(IFNULL(tr.status, '')) NOT IN ('closed', 'resolved')
            )`;
            db.get(gangSql, [tid, tid, techId, String(techId)], (err2, gRow) => {
                if (err2) {
                    logger.error('[mobile-adapter] dashboard gangguan:', err2);
                    return sendStats(row, null);
                }
                sendStats(row, gRow && gRow.n != null ? gRow.n : 0);
            });
            return;
        }
        sendStats(row, null);
    });
});

router.get('/admin/customers/overview', verifyToken, allowFieldOps, (req, res) => {
    if (!req.user || !isAdminLike(req.user && req.user.role)) {
        return res.status(403).json({ success: false, message: 'Hanya admin' });
    }

    const tenantId = hasTenantContext() ? getTenantId() : (req.tenantId ?? null);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const tid = Number(tenantId);

    const amAreas = getMobileAreaManagerAreaIds(req);
    let cuScope = '';
    let bareScope = '';
    let invScope = '';
    let payScope = '';
    if (amAreas !== null) {
        if (!amAreas.length) {
            return res.json({
                success: true,
                data: {
                    period: { month: 0, year: new Date().getFullYear(), label: '-' },
                    total_customers: 0, total_customer_amount: 0, active_customers: 0,
                    active_customer_amount: 0, new_customers: 0, new_customer_amount: 0,
                    isolir_customers: 0, inactive_customers: 0, isolir_cuti_customers: 0,
                    stopped_customers: 0, unpaid_invoices: 0, unpaid_amount: 0,
                    paid_invoices: 0, paid_amount: 0, cash_transactions: 0, cash_amount: 0,
                    online_transactions: 0, online_amount: 0
                }
            });
        }
        cuScope = ` AND ${sqlAreaManagerCustomerScope('cu', amAreas)}`;
        bareScope = ` AND ${sqlAreaManagerCustomerScope('customers', amAreas)}`;
        invScope = ` AND EXISTS (SELECT 1 FROM customers cu WHERE cu.id = i.customer_id AND cu.tenant_id = i.tenant_id AND ${sqlAreaManagerCustomerScope('cu', amAreas)})`;
        payScope = ` AND EXISTS (
            SELECT 1 FROM invoices pi
            INNER JOIN customers cu ON cu.id = pi.customer_id AND cu.tenant_id = pi.tenant_id
            WHERE pi.id = p.invoice_id AND ${sqlAreaManagerCustomerScope('cu', amAreas)}
        )`;
    }

    const now = new Date();
    const year = Math.max(2000, parseInt(req.query.year, 10) || now.getFullYear());
    const allYear = String(req.query.month || '').toLowerCase() === 'all' || String(req.query.month || '') === '0';
    const month = allYear ? 0 : Math.min(12, Math.max(1, parseInt(req.query.month, 10) || (now.getMonth() + 1)));
    const start = allYear ? `${year}-01-01` : `${year}-${String(month).padStart(2, '0')}-01`;
    const nextDate = allYear ? new Date(year + 1, 0, 1) : new Date(year, month, 1);
    const end = `${nextDate.getFullYear()}-${String(nextDate.getMonth() + 1).padStart(2, '0')}-01`;
    const monthNames = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

    let sql = `
        SELECT
            (SELECT COUNT(*) FROM customers cu
             WHERE cu.tenant_id = ?${cuScope}
               AND date(COALESCE(cu.join_date, cu.created_at, '1970-01-01')) < date(?)) AS total_customers,
            (SELECT COALESCE(SUM(
                CASE WHEN p.price IS NOT NULL
                    THEN ROUND(p.price * (1.0 + COALESCE(p.tax_rate, 11.00) / 100.0))
                    ELSE 0
                END
            ), 0)
             FROM customers cu
             LEFT JOIN packages p ON p.id = cu.package_id
             WHERE cu.tenant_id = ?${cuScope}
               AND date(COALESCE(cu.join_date, cu.created_at, '1970-01-01')) < date(?)) AS total_customer_amount,
            (SELECT COUNT(*) FROM customers cu
             WHERE cu.tenant_id = ?${cuScope}
               AND LOWER(COALESCE(cu.status, '')) IN ('active', 'aktif')
               AND date(COALESCE(cu.join_date, cu.created_at, '1970-01-01')) < date(?)) AS active_customers,
            (SELECT COALESCE(SUM(
                CASE WHEN p.price IS NOT NULL
                    THEN ROUND(p.price * (1.0 + COALESCE(p.tax_rate, 11.00) / 100.0))
                    ELSE 0
                END
            ), 0)
             FROM customers cu
             LEFT JOIN packages p ON p.id = cu.package_id
             WHERE cu.tenant_id = ?${cuScope}
               AND LOWER(COALESCE(cu.status, '')) IN ('active', 'aktif')
               AND date(COALESCE(cu.join_date, cu.created_at, '1970-01-01')) < date(?)) AS active_customer_amount,
            (SELECT COUNT(*) FROM customers
             WHERE tenant_id = ?${bareScope}
               AND date(COALESCE(join_date, created_at, '1970-01-01')) >= date(?)
               AND date(COALESCE(join_date, created_at, '1970-01-01')) < date(?)) AS new_customers,
            (SELECT COALESCE(SUM(
                CASE WHEN p.price IS NOT NULL
                    THEN ROUND(p.price * (1.0 + COALESCE(p.tax_rate, 11.00) / 100.0))
                    ELSE 0
                END
            ), 0)
             FROM customers cu
             LEFT JOIN packages p ON p.id = cu.package_id
             WHERE cu.tenant_id = ?${cuScope}
               AND date(COALESCE(cu.join_date, cu.created_at, '1970-01-01')) >= date(?)
               AND date(COALESCE(cu.join_date, cu.created_at, '1970-01-01')) < date(?)) AS new_customer_amount,
            (SELECT COUNT(*) FROM customers cu
             WHERE cu.tenant_id = ?${cuScope}
               AND LOWER(COALESCE(cu.status, '')) IN ('suspended', 'isolir')
               AND date(COALESCE(cu.join_date, cu.created_at, '1970-01-01')) < date(?)) AS isolir_customers,
            (SELECT COUNT(*) FROM customers cu
             WHERE cu.tenant_id = ?${cuScope}
               AND LOWER(COALESCE(cu.status, '')) IN ('inactive', 'nonaktif')
               AND date(COALESCE(cu.join_date, cu.created_at, '1970-01-01')) < date(?)) AS inactive_customers,
            (SELECT COUNT(*) FROM customers cu
             WHERE cu.tenant_id = ?${cuScope}
               AND LOWER(COALESCE(cu.status, '')) IN ('inactive', 'register')
               AND date(COALESCE(cu.join_date, cu.created_at, '1970-01-01')) < date(?)) AS isolir_cuti_customers,
            (SELECT COUNT(*) FROM customers cu
             WHERE cu.tenant_id = ?${cuScope}
               AND LOWER(COALESCE(cu.status, '')) IN ('berhenti', 'stopped', 'terminated', 'cancelled')
               AND date(COALESCE(cu.join_date, cu.created_at, '1970-01-01')) < date(?)) AS stopped_customers,

            (SELECT COUNT(*) FROM invoices i
             WHERE i.tenant_id = ?${invScope}
               AND date(COALESCE(i.created_at, i.due_date, '1970-01-01')) >= date(?)
               AND date(COALESCE(i.created_at, i.due_date, '1970-01-01')) < date(?)
               AND i.status = 'unpaid'
               AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)) AS unpaid_invoices,
            (SELECT COALESCE(SUM(i.amount), 0) FROM invoices i
             WHERE i.tenant_id = ?${invScope}
               AND date(COALESCE(i.created_at, i.due_date, '1970-01-01')) >= date(?)
               AND date(COALESCE(i.created_at, i.due_date, '1970-01-01')) < date(?)
               AND i.status = 'unpaid'
               AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)) AS unpaid_amount,
            (SELECT COUNT(*) FROM invoices i
             WHERE i.tenant_id = ?${invScope}
               AND date(COALESCE(i.payment_date, i.created_at, '1970-01-01')) >= date(?)
               AND date(COALESCE(i.payment_date, i.created_at, '1970-01-01')) < date(?)
               AND i.status = 'paid'
               AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)) AS paid_invoices,
            (SELECT COALESCE(SUM(i.amount), 0) FROM invoices i
             WHERE i.tenant_id = ?${invScope}
               AND date(COALESCE(i.payment_date, i.created_at, '1970-01-01')) >= date(?)
               AND date(COALESCE(i.payment_date, i.created_at, '1970-01-01')) < date(?)
               AND i.status = 'paid'
               AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)) AS paid_amount,

            (SELECT COUNT(*) FROM payments p
             WHERE p.tenant_id = ?${payScope}
               AND date(COALESCE(p.payment_date, '1970-01-01')) >= date(?)
               AND date(COALESCE(p.payment_date, '1970-01-01')) < date(?)
               AND LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%transfer%'
               AND LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%online%'
               AND LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%qris%'
               AND LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%gateway%') AS cash_transactions,
            (SELECT COALESCE(SUM(p.amount), 0) FROM payments p
             WHERE p.tenant_id = ?${payScope}
               AND date(COALESCE(p.payment_date, '1970-01-01')) >= date(?)
               AND date(COALESCE(p.payment_date, '1970-01-01')) < date(?)
               AND LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%transfer%'
               AND LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%online%'
               AND LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%qris%'
               AND LOWER(TRIM(COALESCE(p.payment_method, 'cash'))) NOT LIKE '%gateway%') AS cash_amount,
            (SELECT COUNT(*) FROM payments p
             WHERE p.tenant_id = ?${payScope}
               AND date(COALESCE(p.payment_date, '1970-01-01')) >= date(?)
               AND date(COALESCE(p.payment_date, '1970-01-01')) < date(?)
               AND (
                    LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%transfer%'
                 OR LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%online%'
                 OR LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%qris%'
                 OR LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%gateway%'
               )) AS online_transactions,
            (SELECT COALESCE(SUM(p.amount), 0) FROM payments p
             WHERE p.tenant_id = ?${payScope}
               AND date(COALESCE(p.payment_date, '1970-01-01')) >= date(?)
               AND date(COALESCE(p.payment_date, '1970-01-01')) < date(?)
               AND (
                    LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%transfer%'
                 OR LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%online%'
                 OR LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%qris%'
                 OR LOWER(TRIM(COALESCE(p.payment_method, ''))) LIKE '%gateway%'
               )) AS online_amount,

            (SELECT COUNT(*) FROM invoices i
             WHERE i.tenant_id = ?${invScope}
               AND i.status = 'unpaid' AND date(i.due_date) < date('now', 'localtime')) AS overdue_invoices,
            (SELECT COUNT(DISTINCT i.customer_id) FROM invoices i
             WHERE i.tenant_id = ?${invScope}
               AND i.status = 'unpaid' AND date(i.due_date) < date('now', 'localtime')) AS arrears_customers
    `;
    const params = [];
    const pushCu = (...base) => { params.push(...base); };
    const pushBare = pushCu;
    const pushInv = pushCu;
    const pushPay = pushCu;
    pushCu(tid, end); // total_customers
    pushCu(tid, end); // total_customer_amount
    pushCu(tid, end); // active_customers
    pushCu(tid, end); // active_customer_amount
    pushBare(tid, start, end); // new_customers
    pushCu(tid, start, end); // new_customer_amount
    pushCu(tid, end); // isolir_customers
    pushCu(tid, end); // inactive_customers
    pushCu(tid, end); // isolir_cuti_customers
    pushCu(tid, end); // stopped_customers
    for (let i = 0; i < 4; i++) pushInv(tid, start, end); // unpaid/paid count+amount
    for (let i = 0; i < 4; i++) pushPay(tid, start, end); // cash/online count+amount
    pushInv(tid); // overdue
    pushInv(tid); // arrears

    db.get(sql, params, (err, row) => {
        if (err) {
            logger.error('[mobile-adapter] admin/customers/overview:', err);
            return res.status(500).json({ success: false, message: err.message });
        }
        const n = (v) => Number(v) || 0;
        const unpaidCount = n(row.unpaid_invoices);
        return res.json({
            success: true,
            data: {
                period: { month, year, month_name: allYear ? 'Satu tahun' : monthNames[month - 1] },
                notice: `Ada ${unpaidCount} Pelanggan belum bayar bulan ${monthNames[month - 1]} ${year}`,
                customers: {
                    total: n(row.total_customers),
                    total_amount: n(row.total_customer_amount),
                    active: n(row.active_customers),
                    active_amount: n(row.active_customer_amount),
                    new_this_month: n(row.new_customers),
                    new_this_month_amount: n(row.new_customer_amount),
                    isolir_transactions: n(row.isolir_customers),
                    inactive_customers: n(row.inactive_customers),
                    isolir_cuti: n(row.isolir_cuti_customers),
                    stopped: n(row.stopped_customers)
                },
                invoices: {
                    unpaid_count: unpaidCount,
                    unpaid_amount: n(row.unpaid_amount),
                    paid_count: n(row.paid_invoices),
                    paid_amount: n(row.paid_amount)
                },
                transactions: {
                    cash_count: n(row.cash_transactions),
                    cash_amount: n(row.cash_amount),
                    online_count: n(row.online_transactions),
                    online_amount: n(row.online_amount)
                },
                late: {
                    overdue_count: n(row.overdue_invoices),
                    arrears_count: n(row.arrears_customers)
                }
            }
        });
    });
});

// --- Tasks: instalasi + tiket gangguan untuk teknisi login ---
// ?history=1 → hanya tugas selesai (untuk riwayat profil). Tanpa param → hanya tugas aktif.
router.get('/tasks', verifyToken, requireTechnician, (req, res) => {
    const role = req.user && req.user.role;
    const isAdmin = isAdminLike(role);
    const techId = parseTechnicianId(req);
    if (!isAdmin && !techId) {
        return res.status(400).json({ success: false, message: 'ID teknisi tidak valid' });
    }

    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }

    const history = String(req.query.history || '') === '1';
    const includePppoePasswords = String(req.query.include_passwords || '') === '1';
    const monthRaw = req.query.month;
    const yearRaw = req.query.year;
    let periodStart = null;
    let periodEnd = null;
    if (monthRaw != null || yearRaw != null) {
        const year = parseInt(yearRaw || String(new Date().getFullYear()), 10);
        const monthText = String(monthRaw || 'all').toLowerCase();
        if (!Number.isFinite(year) || year < 2000 || year > 2100) {
            return res.status(400).json({ success: false, message: 'Tahun filter tidak valid' });
        }
        if (monthText === 'all' || monthText === '0') {
            periodStart = `${year}-01-01`;
            periodEnd = `${year + 1}-01-01`;
        } else {
            const month = parseInt(monthText, 10);
            if (!Number.isFinite(month) || month < 1 || month > 12) {
                return res.status(400).json({ success: false, message: 'Bulan filter tidak valid' });
            }
            periodStart = `${year}-${String(month).padStart(2, '0')}-01`;
            const nextYear = month === 12 ? year + 1 : year;
            const nextMonth = month === 12 ? 1 : month + 1;
            periodEnd = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
        }
    }

    let installWhere = isAdmin
        ? history
            ? `LOWER(ij.status) IN ('completed','cancelled')`
            : `LOWER(ij.status) NOT IN ('completed','cancelled')`
        : history
            ? `(ij.assigned_technician_id = ? OR CAST(ij.assigned_technician_id AS TEXT) = ?) AND LOWER(ij.status) IN ('completed','cancelled')`
            : `${sqlInstallationJobAccessibleByTech('ij')} AND LOWER(ij.status) NOT IN ('completed','cancelled')`;
    const installParams = isAdmin ? [] : [techId, String(techId)];
    installWhere += ' AND ij.tenant_id = ?';
    installParams.push(tenantId);
    const amAreas = getMobileAreaManagerAreaIds(req);
    if (amAreas !== null) {
        installWhere += ` AND EXISTS (
            SELECT 1 FROM customers amc
            WHERE amc.id = ij.customer_id AND amc.tenant_id = ij.tenant_id
              AND ${sqlAreaManagerCustomerScope('amc', amAreas)}
        )`;
    }
    if (periodStart && periodEnd) {
        installWhere += ` AND date(COALESCE(ij.updated_at, ij.created_at, '1970-01-01')) >= date(?)
            AND date(COALESCE(ij.updated_at, ij.created_at, '1970-01-01')) < date(?)`;
        installParams.push(periodStart, periodEnd);
    }

    const installSql = `
        SELECT ij.*, p.name AS package_name,
            (SELECT t.name FROM technicians t WHERE t.id = ij.assigned_technician_id) AS technician_name,
            (SELECT COALESCE(NULLIF(TRIM(c.area), ''), ar.nama_area, '')
             FROM customers c
             LEFT JOIN areas ar ON ar.id = c.area_id
             WHERE c.id = ij.customer_id AND c.tenant_id = ij.tenant_id
             LIMIT 1) AS customer_area,
            COALESCE(
                (SELECT COALESCE(NULLIF(TRIM(pppoe_username), ''), NULLIF(TRIM(username), ''))
                 FROM customers WHERE id = ij.customer_id AND NULLIF(ij.customer_id, 0) IS NOT NULL
                   AND tenant_id = ?),
                (SELECT COALESCE(NULLIF(TRIM(pppoe_username), ''), NULLIF(TRIM(username), ''))
                 FROM customers cu
                 WHERE (ij.customer_id IS NULL OR ij.customer_id = 0)
                   AND cu.tenant_id = ?
                   AND NULLIF(TRIM(IFNULL(ij.customer_phone, '')), '') IS NOT NULL
                   AND REPLACE(REPLACE(REPLACE(LOWER(TRIM(cu.phone)), ' ', ''), '-', ''), '+', '') =
                       REPLACE(REPLACE(REPLACE(LOWER(TRIM(ij.customer_phone)), ' ', ''), '-', ''), '+', '')
                 ORDER BY cu.id DESC LIMIT 1)
            ) AS cust_pppoe_username,
            NULL AS cust_pppoe_password
        FROM installation_jobs ij
        LEFT JOIN packages p ON ij.package_id = p.id
        WHERE ${installWhere}
        ORDER BY ij.updated_at DESC, ij.created_at DESC
        LIMIT 200
    `;
    // Param subquery pelanggan (2x tenantId) di depan params WHERE.
    const installSqlParams = [tenantId, tenantId, ...installParams];

    let troubleWhere = isAdmin
        ? history
            ? `LOWER(status) IN ('closed','resolved')`
            : `LOWER(status) NOT IN ('closed','resolved')`
        : history
            ? `(assigned_technician_id = ? OR CAST(assigned_technician_id AS TEXT) = ?)
            AND LOWER(status) IN ('closed','resolved')`
            : `(
                assigned_technician_id = ?
                OR CAST(assigned_technician_id AS TEXT) = ?
                OR IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0')
            )
            AND LOWER(status) NOT IN ('closed','resolved')`;
    const troubleParams = isAdmin ? [] : [techId, String(techId)];
    troubleWhere += ' AND tenant_id = ?';
    troubleParams.push(tenantId);
    if (amAreas !== null) {
        troubleWhere += ` AND EXISTS (
            SELECT 1 FROM customers amc
            WHERE amc.tenant_id = trouble_reports.tenant_id
              AND ${sqlTroubleTicketCustomerMatch('amc', 'trouble_reports')}
              AND ${sqlAreaManagerCustomerScope('amc', amAreas)}
        )`;
    }
    if (periodStart && periodEnd) {
        troubleWhere += ` AND date(COALESCE(updated_at, created_at, '1970-01-01')) >= date(?)
            AND date(COALESCE(updated_at, created_at, '1970-01-01')) < date(?)`;
        troubleParams.push(periodStart, periodEnd);
    }

    db.all(installSql, installSqlParams, (err1, installRows) => {
        if (err1) {
            logger.error('[mobile-adapter] tasks install:', err1);
            return res.status(500).json({ success: false, message: 'Gagal memuat tugas instalasi' });
        }
        db.all(
            `SELECT trouble_reports.*,
                    (SELECT t.name FROM technicians t WHERE t.id = trouble_reports.assigned_technician_id) AS technician_name,
                    (SELECT COALESCE(NULLIF(TRIM(c.area), ''), ar.nama_area, '')
                     FROM customers c
                     LEFT JOIN areas ar ON ar.id = c.area_id
                     WHERE c.tenant_id = trouble_reports.tenant_id
                       AND (
                         (trouble_reports.customer_id IS NOT NULL AND trouble_reports.customer_id != 0 AND c.id = trouble_reports.customer_id)
                         OR LOWER(TRIM(c.name)) = LOWER(TRIM(trouble_reports.name))
                       )
                     ORDER BY CASE
                       WHEN trouble_reports.customer_id IS NOT NULL AND c.id = trouble_reports.customer_id THEN 0
                       ELSE 1
                     END, c.id DESC
                     LIMIT 1) AS customer_area
             FROM trouble_reports
             WHERE ${troubleWhere}
             ORDER BY updated_at DESC, created_at DESC
             LIMIT 200`,
            troubleParams,
            async (err2, troubleRows) => {
                if (err2) {
                    logger.error('[mobile-adapter] tasks trouble:', err2);
                    return res.status(500).json({ success: false, message: 'Gagal memuat tiket' });
                }

                const { resolvePppoeCleartextFromRadiusOnly } = includePppoePasswords
                    ? require('../../utils/pppoePasswordPolicy')
                    : { resolvePppoeCleartextFromRadiusOnly: null };

                const tasks = [];
                for (const row of installRows || []) {
                    const activityAt = row.updated_at || row.created_at || '';
                    const stLow = String(row.status || '').toLowerCase();
                    const ws =
                        row.work_started_at ||
                        (stLow === 'in_progress' ? row.updated_at || null : null);
                    const pppUser =
                        (row.cust_pppoe_username && String(row.cust_pppoe_username).trim()) || '';
                    let pppPass = null;
                    if (includePppoePasswords && pppUser) {
                        try {
                            pppPass = await resolvePppoeCleartextFromRadiusOnly(pppUser);
                        } catch (radErr) {
                            logger.warn('[mobile-adapter] tasks install RADIUS password:', radErr.message || radErr);
                        }
                    }
                    tasks.push({
                        id: row.id,
                        type: 'INSTALL',
                        job_number: row.job_number || null,
                        title: `PSB · ${row.job_number || ''}`,
                        customer: row.customer_name,
                        address: row.customer_address,
                        phone: row.customer_phone,
                        area: row.customer_area || '',
                        customer_id: (() => {
                            const c = row.customer_id != null ? parseInt(row.customer_id, 10) : NaN;
                            return Number.isFinite(c) && c > 0 ? c : null;
                        })(),
                        status: mapDisplayStatusInstall(row.status),
                        priority: mapInstallPriority(row.priority),
                        description: row.notes || row.package_name || '',
                        package_name: row.package_name || null,
                        sector: 'PSB',
                        created_at: row.created_at || '',
                        activity_at: activityAt,
                        work_started_at: ws,
                        scheduled_date: row.installation_date || null,
                        assigned_technician_id: row.assigned_technician_id || null,
                        technician_name: row.technician_name || null,
                        work_duration_seconds: row.work_duration_seconds ?? null,
                        completed_at: row.completed_at || (stLow === 'completed' ? row.updated_at || null : null),
                        completion_note: stLow === 'completed' ? extractInstallCompletionNote(row) : null,
                        pppoe_username: pppUser || null,
                        pppoe_password: pppPass
                    });
                }
                for (const row of troubleRows || []) {
                    const activityAt = row.updated_at || row.created_at || '';
                    const stLow = String(row.status || '').toLowerCase();
                    const ws =
                        row.work_started_at ||
                        (stLow === 'in_progress' ? row.updated_at || null : null);
                    const trDone = stLow === 'resolved' || stLow === 'closed';
                    const trCompletion = trDone ? extractTroubleCompletion(row) : { note: null, at: null };
                    tasks.push({
                        id: row.id,
                        type: 'TR',
                        title: row.category || 'Tiket gangguan',
                        customer: row.name,
                        address: row.location || '',
                        phone: row.phone,
                        area: row.customer_area || '',
                        customer_id: (() => {
                            const c = row.customer_id != null ? parseInt(row.customer_id, 10) : NaN;
                            return Number.isFinite(c) && c > 0 ? c : null;
                        })(),
                        status: mapDisplayStatusTrouble(row.status),
                        priority: mapInstallPriority(row.priority),
                        description: row.description || '',
                        sector: 'TIKET',
                        created_at: row.created_at || '',
                        activity_at: activityAt,
                        work_started_at: ws,
                        assigned_technician_id: row.assigned_technician_id || null,
                        technician_name: row.technician_name || null,
                        work_duration_seconds: row.work_duration_seconds ?? null,
                        completed_at: trDone ? trCompletion.at || row.updated_at || null : null,
                        completion_note: trCompletion.note
                    });
                }
                tasks.sort((a, b) => String(b.activity_at || '').localeCompare(String(a.activity_at || '')));
                res.json({ success: true, data: tasks });
            }
        );
    });
});

router.get('/tasks/form-options', verifyToken, allowFieldOps, (req, res) => {
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const sql = `
        SELECT
            t.id,
            t.name AS technician_name,
            t.phone,
            t.role,
            t.area_coverage,
            COALESCE(e.nama_lengkap, t.name) AS employee_name
        FROM technicians t
        LEFT JOIN employees e
          ON REPLACE(REPLACE(REPLACE(TRIM(IFNULL(e.no_hp, '')), ' ', ''), '-', ''), '+', '') =
             REPLACE(REPLACE(REPLACE(TRIM(IFNULL(t.phone, '')), ' ', ''), '-', ''), '+', '')
          AND e.tenant_id = t.tenant_id
        WHERE IFNULL(t.is_active, 1) = 1
          AND t.tenant_id = ?
          AND LOWER(IFNULL(t.role, 'technician')) IN ('technician', 'field_officer', 'admin')
        ORDER BY employee_name COLLATE NOCASE ASC, t.name COLLATE NOCASE ASC
    `;
    db.all(sql, [tenantId], (err, rows) => {
        if (err) {
            logger.error('[mobile-adapter] tasks/form-options:', err);
            return res.status(500).json({ success: false, message: 'Gagal memuat teknisi' });
        }
        res.json({
            success: true,
            data: {
                technicians: (rows || []).map((row) => ({
                    id: row.id,
                    name: row.employee_name || row.technician_name || `Teknisi #${row.id}`,
                    phone: row.phone || '',
                    role: row.role || 'technician',
                    area_coverage: row.area_coverage || ''
                }))
            }
        });
    });
});

router.post('/tasks/installations', verifyToken, allowFieldOps, async (req, res) => {
    try {
        const tenantId = resolveReqTenantId(req);
        if (tenantId == null) {
            return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
        }
        const body = req.body || {};
        const customerId = parseInt(body.customer_id, 10);
        const packageId = parseInt(body.package_id, 10);
        const technicianId = parseInt(body.assigned_technician_id, 10);
        const manualCustomerName = String(body.customer_name || '').trim();
        const priority = String(body.priority || 'normal').trim() || 'normal';
        const notes = String(body.notes || '').trim();
        const equipmentNeeded = String(body.equipment_needed || '').trim();
        const requestedDate = String(body.installation_date || '').trim();
        const requestedTime = String(body.installation_time || '').trim();
        const localTs = getLocalTimestamp();
        const installationDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
            ? requestedDate
            : localTs.slice(0, 10);
        const installationTime = /^\d{2}:\d{2}/.test(requestedTime)
            ? requestedTime.slice(0, 5)
            : localTs.slice(11, 16);

        if ((!Number.isFinite(customerId) || customerId <= 0) && !manualCustomerName) {
            return res.status(400).json({ success: false, message: 'Nama pelanggan wajib diisi' });
        }
        let customer = null;
        if (Number.isFinite(customerId) && customerId > 0) {
            customer = await new Promise((resolve, reject) => {
                db.get(
                    'SELECT id, name, phone, address, latitude, longitude, package_id FROM customers WHERE id = ? AND tenant_id = ?',
                    [customerId, tenantId],
                    (err, row) => (err ? reject(err) : resolve(row))
                );
            });
            if (!customer) {
                return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
            }
            if (!(await assertMobileAreaManagerCustomer(req, customerId))) {
                return res.status(403).json({ success: false, message: 'Pelanggan di luar wilayah Anda' });
            }
        }
        const resolvedPackageId =
            Number.isFinite(packageId) && packageId > 0
                ? packageId
                : customer && Number.isFinite(Number(customer.package_id)) && Number(customer.package_id) > 0
                    ? Number(customer.package_id)
                    : null;
        const customerName = customer ? customer.name : manualCustomerName;
        const customerPhone = customer ? customer.phone : (body.customer_phone ? String(body.customer_phone).trim() : null);
        const customerAddress = customer
            ? customer.address
            : (body.customer_address ? String(body.customer_address).trim() : null);

        let technician = null;
        const hasAssignedTechnician = Number.isFinite(technicianId) && technicianId > 0;
        if (hasAssignedTechnician) {
            technician = await new Promise((resolve, reject) => {
                db.get(
                    'SELECT id, name, phone, role FROM technicians WHERE id = ? AND IFNULL(is_active, 1) = 1 AND tenant_id = ?',
                    [technicianId, tenantId],
                    (err, row) => (err ? reject(err) : resolve(row))
                );
            });
            if (!technician) {
                return res.status(404).json({ success: false, message: 'Teknisi tidak ditemukan atau tidak aktif' });
            }
        }

        const ymd = localTs.slice(0, 10).replace(/-/g, '');
        const psbPrefix = `PSB-${ymd}`;
        const assignedAt = hasAssignedTechnician ? getLocalTimestamp() : null;
        const initialStatus = hasAssignedTechnician ? 'assigned' : 'scheduled';

        async function nextPsbJobNumber() {
            const lastJobNumber = await new Promise((resolve, reject) => {
                db.get(
                    'SELECT job_number FROM installation_jobs WHERE job_number LIKE ? AND tenant_id = ? ORDER BY job_number DESC LIMIT 1',
                    [`${psbPrefix}%`, tenantId],
                    (err, row) => (err ? reject(err) : resolve(row ? row.job_number : null))
                );
            });
            let jobCounter = 1;
            if (lastJobNumber && String(lastJobNumber).startsWith(psbPrefix)) {
                const lastCounter = parseInt(String(lastJobNumber).slice(psbPrefix.length), 10);
                if (Number.isFinite(lastCounter) && lastCounter >= 0) jobCounter = lastCounter + 1;
            }
            return `${psbPrefix}${String(jobCounter).padStart(3, '0')}`;
        }

        let jobNumber = null;
        let jobId = null;
        const insertSql = `INSERT INTO installation_jobs (
                    job_number, customer_name, customer_phone, customer_address, customer_id,
                    package_id, installation_date, installation_time, assigned_technician_id,
                    status, priority, notes, equipment_needed, estimated_duration,
                    customer_latitude, customer_longitude, created_by_admin_id, assigned_at, tenant_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
        for (let attempt = 0; attempt < 8; attempt++) {
            jobNumber = await nextPsbJobNumber();
            try {
                jobId = await new Promise((resolve, reject) => {
                    db.run(
                        insertSql,
                        [
                            jobNumber,
                            customerName,
                            customerPhone,
                            customerAddress,
                            customer ? customer.id : null,
                            resolvedPackageId,
                            installationDate,
                            installationTime,
                            hasAssignedTechnician ? technicianId : null,
                            initialStatus,
                            priority,
                            notes || null,
                            equipmentNeeded || null,
                            parseInt(body.estimated_duration, 10) || 120,
                            customer ? customer.latitude || null : null,
                            customer ? customer.longitude || null : null,
                            req.user && req.user.id ? req.user.id : null,
                            assignedAt,
                            tenantId
                        ],
                        function (err) {
                            if (err) reject(err);
                            else resolve(this.lastID);
                        }
                    );
                });
                break;
            } catch (insErr) {
                const msg = String(insErr && insErr.message || '');
                if (/UNIQUE/i.test(msg) && attempt < 7) {
                    logger.warn(`[mobile-adapter] job_number conflict ${jobNumber}, retry ${attempt + 1}`);
                    continue;
                }
                throw insErr;
            }
        }
        if (!jobId) {
            throw new Error('Gagal mengalokasikan nomor job instalasi');
        }

        db.run(
            `INSERT INTO installation_job_status_history (
                job_id, old_status, new_status, changed_by_type, changed_by_id, notes, tenant_id
            ) VALUES (?, NULL, ?, 'admin', ?, ?, ?)`,
            [
                jobId,
                initialStatus,
                (req.user && req.user.id) || 0,
                `Job instalasi dibuat dari mobile: ${jobNumber}`,
                tenantId
            ],
            (histErr) => {
                if (histErr) logger.warn('[mobile-adapter] task history create:', histErr.message);
            }
        );

        try {
            const fieldNotif = require('../../config/technicianFieldNotifications');
            const notifPayload = {
                id: jobId,
                job_number: jobNumber,
                customer_name: customerName
            };
            if (hasAssignedTechnician) {
                await fieldNotif.notifyInstallationJob(technicianId, notifPayload);
            } else {
                const techRows = await new Promise((resolve, reject) => {
                    db.all(
                        `SELECT id FROM technicians
                         WHERE is_active = 1
                           AND tenant_id = ?
                           AND LOWER(IFNULL(role, 'technician')) = 'technician'`,
                        [tenantId],
                        (err, rows) => (err ? reject(err) : resolve(rows || []))
                    );
                });
                for (const tr of techRows) {
                    const tid = parseInt(tr.id, 10);
                    if (Number.isFinite(tid) && tid > 0) {
                        await fieldNotif.notifyInstallationJob(tid, notifPayload);
                    }
                }
            }
        } catch (nfErr) {
            logger.warn('[mobile-adapter] task field notification:', nfErr.message || nfErr);
        }

        res.json({
            success: true,
            message: 'Tugas pemasangan baru berhasil disimpan',
            data: { id: jobId, job_number: jobNumber }
        });
    } catch (error) {
        logger.error('[mobile-adapter] create installation task:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal menyimpan tugas' });
    }
});

router.post('/tasks/trouble', verifyToken, allowFieldOps, async (req, res) => {
    try {
        const tenantId = resolveReqTenantId(req);
        if (tenantId == null) {
            return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
        }
        const body = req.body || {};
        const name = String(body.name || '').trim();
        const phone = normalizePhone(String(body.phone || '').trim());
        const location = String(body.location || '').trim();
        const category = String(body.category || '').trim();
        const description = String(body.description || '').trim();
        const priority = String(body.priority || 'Normal').trim() || 'Normal';
        const assignedRaw = body.assignedTechnicianId || body.assigned_technician_id;
        const assignedTechnicianId = parseInt(String(assignedRaw || ''), 10);
        const customerRaw = body.customerId || body.customer_id;
        const customerId = parseInt(String(customerRaw || ''), 10);

        if (!name || !phone || !location || !category) {
            return res.status(400).json({
                success: false,
                message: 'Nama pelapor, nomor telepon, lokasi, dan kategori wajib diisi'
            });
        }

        // Pastikan teknisi / pelanggan milik tenant aktif (cegah assign lintas tenant).
        if (Number.isFinite(assignedTechnicianId) && assignedTechnicianId > 0) {
            const techOk = await new Promise((resolve, reject) => {
                db.get(
                    'SELECT id FROM technicians WHERE id = ? AND tenant_id = ? AND IFNULL(is_active, 1) = 1',
                    [assignedTechnicianId, tenantId],
                    (err, row) => (err ? reject(err) : resolve(!!row))
                );
            });
            if (!techOk) {
                return res.status(404).json({ success: false, message: 'Teknisi tidak ditemukan atau tidak aktif' });
            }
        }
        if (Number.isFinite(customerId) && customerId > 0) {
            const custOk = await new Promise((resolve, reject) => {
                db.get(
                    'SELECT id FROM customers WHERE id = ? AND tenant_id = ?',
                    [customerId, tenantId],
                    (err, row) => (err ? reject(err) : resolve(!!row))
                );
            });
            if (!custOk) {
                return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
            }
            if (!(await assertMobileAreaManagerCustomer(req, customerId))) {
                return res.status(403).json({ success: false, message: 'Pelanggan di luar wilayah Anda' });
            }
        }

        const { createTroubleReport } = require('../../config/troubleReport');
        const report = await createTroubleReport({
            name,
            phone,
            location,
            category,
            description,
            assignedTechnicianId:
                Number.isFinite(assignedTechnicianId) && assignedTechnicianId > 0 ? assignedTechnicianId : null,
            priority,
            customerId: Number.isFinite(customerId) && customerId > 0 ? customerId : null
        });

        try {
            const fieldNotif = require('../../config/technicianFieldNotifications');
            if (Number.isFinite(assignedTechnicianId) && assignedTechnicianId > 0) {
                await fieldNotif.notifyTroubleTicket(assignedTechnicianId, report);
            } else {
                const techRows = await new Promise((resolve, reject) => {
                    db.all(
                        `SELECT id FROM technicians
                         WHERE is_active = 1
                           AND tenant_id = ?
                           AND LOWER(IFNULL(role, 'technician')) = 'technician'`,
                        [tenantId],
                        (err, rows) => (err ? reject(err) : resolve(rows || []))
                    );
                });
                for (const tr of techRows) {
                    const tid = parseInt(tr.id, 10);
                    if (Number.isFinite(tid) && tid > 0) {
                        await fieldNotif.notifyTroubleTicket(tid, report);
                    }
                }
            }
        } catch (nfErr) {
            logger.warn('[mobile-adapter] trouble field notification:', nfErr.message || nfErr);
        }

        res.json({
            success: true,
            message: 'Tiket gangguan berhasil dibuat',
            data: report,
            report
        });
    } catch (error) {
        logger.error('[mobile-adapter] create trouble task:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal membuat tiket gangguan' });
    }
});

/** Zona waktu untuk rentang "minggu ini" (Sen–Min) di kartu performa teknisi. */
const PERF_WEEK_TZ = 'Asia/Jakarta';
const PERF_WEEKDAY_ID = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'];

function jakartaYmdFromInstant(inst) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: PERF_WEEK_TZ,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(inst);
}

function jakartaWeekdayMon0(inst) {
    const wd = new Intl.DateTimeFormat('en-US', { timeZone: PERF_WEEK_TZ, weekday: 'short' }).format(inst);
    const map = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
    return map[wd] ?? 0;
}

function jakartaAddDaysFromInstant(inst, deltaDays) {
    return new Date(inst.getTime() + deltaDays * 86400000);
}

function attendanceDayScore(row) {
    if (!row) return 0;
    const st = String(row.status || '')
        .toLowerCase()
        .trim();
    if (st === 'izin' || st === 'sakit') return 100;
    if (st === 'alpha') return 0;
    const hasIn = row.check_in != null && String(row.check_in).trim() !== '';
    const hasOut = row.check_out != null && String(row.check_out).trim() !== '';
    if (hasOut) return 100;
    if (hasIn) return 70;
    return 0;
}

/** Sen–Min kalender minggu berjalan (Asia/Jakarta), + agregat tugas selesai & skor absensi per hari. */
router.get('/performance/week', verifyToken, requireTechnician, (req, res) => {
    const role = req.user && req.user.role;
    const techId = parseTechnicianId(req);
    const isAdmin = isAdminLike(role);

    const now = new Date();
    let anchor = now;
    for (let i = 0; i < jakartaWeekdayMon0(now); i++) {
        anchor = jakartaAddDaysFromInstant(anchor, -1);
    }
    const weekStartYmd = jakartaYmdFromInstant(anchor);
    const weekEndYmd = jakartaYmdFromInstant(jakartaAddDaysFromInstant(anchor, 6));
    const todayYmd = jakartaYmdFromInstant(now);

    const replyPerfEmptyZeros = () => {
        const daysEmpty = [];
        let cur = anchor;
        for (let i = 0; i < 7; i++) {
            const ymd = jakartaYmdFromInstant(cur);
            daysEmpty.push({
                date: ymd,
                weekday: PERF_WEEKDAY_ID[i],
                is_today: ymd === todayYmd,
                tasks_completed: 0,
                attendance_score: 0
            });
            cur = jakartaAddDaysFromInstant(cur, 1);
        }
        return res.json({
            success: true,
            data: {
                days: daysEmpty,
                tasks_week_total: 0,
                attendance_week_avg: 0,
                employee_matched: false,
                tasks_week_max_per_day: 0
            }
        });
    };

    if (!isAdmin && !techId) {
        return replyPerfEmptyZeros();
    }

    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }

    if (isAdmin) {
        const installSqlAdmin = `
        SELECT substr(COALESCE(updated_at, created_at), 1, 10) AS d, COUNT(*) AS c
        FROM installation_jobs
        WHERE tenant_id = ?
          AND LOWER(status) IN ('completed','cancelled')
          AND substr(COALESCE(updated_at, created_at), 1, 10) >= ?
          AND substr(COALESCE(updated_at, created_at), 1, 10) <= ?
        GROUP BY substr(COALESCE(updated_at, created_at), 1, 10)
    `;
        const troubleSqlAdmin = `
        SELECT substr(COALESCE(updated_at, created_at), 1, 10) AS d, COUNT(*) AS c
        FROM trouble_reports
        WHERE tenant_id = ?
          AND LOWER(status) IN ('closed','resolved')
          AND substr(COALESCE(updated_at, created_at), 1, 10) >= ?
          AND substr(COALESCE(updated_at, created_at), 1, 10) <= ?
        GROUP BY substr(COALESCE(updated_at, created_at), 1, 10)
    `;
        db.all(installSqlAdmin, [tenantId, weekStartYmd, weekEndYmd], (aErr1, installAgg) => {
            if (aErr1) {
                logger.error('[mobile-adapter] performance/week admin install:', aErr1);
                return res.status(500).json({ success: false, message: 'Gagal memuat performa tugas' });
            }
            db.all(troubleSqlAdmin, [tenantId, weekStartYmd, weekEndYmd], (aErr2, troubleAgg) => {
                if (aErr2) {
                    logger.error('[mobile-adapter] performance/week admin trouble:', aErr2);
                    return res.status(500).json({ success: false, message: 'Gagal memuat performa tiket' });
                }
                const taskByDay = {};
                for (const row of installAgg || []) {
                    if (row && row.d) taskByDay[row.d] = (taskByDay[row.d] || 0) + toFiniteNumber(row.c);
                }
                for (const row of troubleAgg || []) {
                    if (row && row.d) taskByDay[row.d] = (taskByDay[row.d] || 0) + toFiniteNumber(row.c);
                }
                const days = [];
                let cur = anchor;
                let tasksWeekTotal = 0;
                let maxTasks = 0;
                for (let i = 0; i < 7; i++) {
                    const ymd = jakartaYmdFromInstant(cur);
                    const tc = toFiniteNumber(taskByDay[ymd]);
                    if (tc > maxTasks) maxTasks = tc;
                    tasksWeekTotal += tc;
                    days.push({
                        date: ymd,
                        weekday: PERF_WEEKDAY_ID[i],
                        is_today: ymd === todayYmd,
                        tasks_completed: tc,
                        attendance_score: 0
                    });
                    cur = jakartaAddDaysFromInstant(cur, 1);
                }
                res.json({
                    success: true,
                    data: {
                        days,
                        tasks_week_total: tasksWeekTotal,
                        attendance_week_avg: 0,
                        employee_matched: false,
                        tasks_week_max_per_day: maxTasks
                    }
                });
            });
        });
        return;
    }

    const installSql = `
        SELECT substr(COALESCE(updated_at, created_at), 1, 10) AS d, COUNT(*) AS c
        FROM installation_jobs
        WHERE tenant_id = ?
          AND assigned_technician_id = ?
          AND LOWER(status) IN ('completed','cancelled')
          AND substr(COALESCE(updated_at, created_at), 1, 10) >= ?
          AND substr(COALESCE(updated_at, created_at), 1, 10) <= ?
        GROUP BY substr(COALESCE(updated_at, created_at), 1, 10)
    `;
    const troubleSql = `
        SELECT substr(COALESCE(updated_at, created_at), 1, 10) AS d, COUNT(*) AS c
        FROM trouble_reports
        WHERE tenant_id = ?
          AND (assigned_technician_id = ? OR CAST(assigned_technician_id AS TEXT) = ?)
          AND LOWER(status) IN ('closed','resolved')
          AND substr(COALESCE(updated_at, created_at), 1, 10) >= ?
          AND substr(COALESCE(updated_at, created_at), 1, 10) <= ?
        GROUP BY substr(COALESCE(updated_at, created_at), 1, 10)
    `;

    db.all(installSql, [tenantId, techId, weekStartYmd, weekEndYmd], (err1, installAgg) => {
        if (err1) {
            logger.error('[mobile-adapter] performance/week install:', err1);
            return res.status(500).json({ success: false, message: 'Gagal memuat performa tugas' });
        }
        db.all(troubleSql, [tenantId, techId, String(techId), weekStartYmd, weekEndYmd], (err2, troubleAgg) => {
            if (err2) {
                logger.error('[mobile-adapter] performance/week trouble:', err2);
                return res.status(500).json({ success: false, message: 'Gagal memuat performa tiket' });
            }
            const taskByDay = {};
            for (const row of installAgg || []) {
                if (row && row.d) taskByDay[row.d] = (taskByDay[row.d] || 0) + toFiniteNumber(row.c);
            }
            for (const row of troubleAgg || []) {
                if (row && row.d) taskByDay[row.d] = (taskByDay[row.d] || 0) + toFiniteNumber(row.c);
            }

            const variants = phoneVariantsForEmployeeLookup(req.user.phone || req.user.username || '');
            const findEmp = (cb) => {
                if (!variants.length) return cb(null, null);
                const ph = variants.map(() => '?').join(',');
                db.get(
                    `SELECT id FROM employees
                     WHERE (status IS NULL OR LOWER(TRIM(status)) = 'aktif')
                       AND tenant_id = ?
                       AND TRIM(no_hp) IN (${ph})
                     LIMIT 1`,
                    [tenantId, ...variants],
                    (e, empRow) => cb(e, empRow)
                );
            };

            findEmp((empErr, empRow) => {
                if (empErr) {
                    logger.error('[mobile-adapter] performance/week employee:', empErr);
                }
                const employeeId = empRow && empRow.id != null ? parseInt(empRow.id, 10) : null;
                const employeeMatched = Number.isFinite(employeeId) && employeeId > 0;

                const finish = (attRows) => {
                    const attByDate = {};
                    for (const r of attRows || []) {
                        if (r && r.date) attByDate[String(r.date).slice(0, 10)] = r;
                    }

                    const days = [];
                    let cur = anchor;
                    let tasksWeekTotal = 0;
                    let attSum = 0;
                    let attCount = 0;
                    let maxTasks = 0;
                    for (let i = 0; i < 7; i++) {
                        const ymd = jakartaYmdFromInstant(cur);
                        const tc = toFiniteNumber(taskByDay[ymd]);
                        if (tc > maxTasks) maxTasks = tc;
                        tasksWeekTotal += tc;
                        const attSc = employeeMatched ? attendanceDayScore(attByDate[ymd]) : 0;
                        if (employeeMatched) {
                            attSum += attSc;
                            attCount += 1;
                        }
                        days.push({
                            date: ymd,
                            weekday: PERF_WEEKDAY_ID[i],
                            is_today: ymd === todayYmd,
                            tasks_completed: tc,
                            attendance_score: attSc
                        });
                        cur = jakartaAddDaysFromInstant(cur, 1);
                    }
                    const attendanceWeekAvg = attCount > 0 ? Math.round((attSum / attCount) * 10) / 10 : 0;
                    res.json({
                        success: true,
                        data: {
                            days,
                            tasks_week_total: tasksWeekTotal,
                            attendance_week_avg: attendanceWeekAvg,
                            employee_matched: employeeMatched,
                            tasks_week_max_per_day: maxTasks
                        }
                    });
                };

                if (!employeeMatched) {
                    return finish([]);
                }
                db.all(
                    `SELECT date, check_in, check_out, status FROM employee_attendance
                     WHERE employee_id = ? AND tenant_id = ? AND date >= ? AND date <= ?`,
                    [employeeId, tenantId, weekStartYmd, weekEndYmd],
                    (aErr, rows) => {
                        if (aErr) {
                            logger.error('[mobile-adapter] performance/week attendance:', aErr);
                            return finish([]);
                        }
                        finish(rows);
                    }
                );
            });
        });
    });
});

function requireAreaManagerTaskParam(req, res, next) {
    const amAreas = getMobileAreaManagerAreaIds(req);
    if (amAreas === null) return next();
    const tenantId = resolveReqTenantId(req);
    const scope = sqlAreaManagerCustomerScope('amc', amAreas);
    let sql;
    let taskId;
    if (req.params.type === 'INSTALL') {
        taskId = parseInt(req.params.id, 10);
        sql = `SELECT 1 FROM installation_jobs ij
            WHERE ij.id = ? AND ij.tenant_id = ?
              AND EXISTS (SELECT 1 FROM customers amc
                  WHERE amc.id = ij.customer_id AND amc.tenant_id = ij.tenant_id AND ${scope})`;
    } else if (req.params.type === 'TR') {
        taskId = String(req.params.id);
        sql = `SELECT 1 FROM trouble_reports tr
            WHERE tr.id = ? AND tr.tenant_id = ?
              AND EXISTS (SELECT 1 FROM customers amc
                  WHERE amc.tenant_id = tr.tenant_id AND ${sqlTroubleTicketCustomerMatch('amc', 'tr')} AND ${scope})`;
    } else {
        return next();
    }
    db.get(sql, [taskId, tenantId], (err, row) => {
        if (err) {
            logger.error('[mobile-adapter] area manager task check', err);
            return res.status(500).json({ success: false, message: err.message });
        }
        if (!row) {
            return res.status(403).json({ success: false, message: 'Tugas di luar wilayah Anda' });
        }
        next();
    });
}

router.post('/tasks/:type/:id/status', verifyToken, requireTechnician, requireAreaManagerTaskParam, (req, res) => {
    const { type, id } = req.params;
    const body = req.body || {};
    const { status } = body;
    if (!status) {
        return res.status(400).json({ success: false, message: 'Status wajib diisi' });
    }
    const roleUser = req.user && req.user.role;
    const isAdminTask = isAdminLike(roleUser);
    const techId = parseTechnicianId(req);
    if (!isAdminTask && !techId) {
        return res.status(400).json({ success: false, message: 'ID teknisi tidak valid' });
    }
    const actorHistoryId = isAdminTask ? 0 : techId;
    const isAmTask = isAreaManagerReq(req);
    const actorLabel = fieldActorLabel(req);
    const histActorType = isAmTask ? 'area_manager' : 'technician';
    const histActorId = isAmTask ? techId || 0 : actorHistoryId;
    const notifyAdminProgress = !isAdminTask || isAmTask;
    const rawStatus = String(status).toLowerCase();
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }

    if (type === 'INSTALL') {
        const jobId = parseInt(id, 10);
        if (!Number.isFinite(jobId)) {
            return res.status(400).json({ success: false, message: 'ID tugas tidak valid' });
        }

        /** Pending dari app teknisi: simpan alasan di notes, kembalikan status ke assigned agar admin melihat di web. */
        if (rawStatus === 'pending' || rawStatus === 'ditunda') {
            const pendingReason = String(body.pending_reason || body.reason || '').trim();
            if (pendingReason.length < 8) {
                return res.status(400).json({
                    success: false,
                    message: 'Alasan pending wajib diisi (minimal 8 karakter)'
                });
            }
            const pickSql = isAdminTask
                ? `SELECT * FROM installation_jobs WHERE id = ? AND tenant_id = ?`
                : `SELECT * FROM installation_jobs WHERE id = ? AND ${sqlInstallationJobAccessibleByTech('installation_jobs')} AND tenant_id = ?`;
            const pickParams = isAdminTask ? [jobId, tenantId] : [jobId, techId, String(techId), tenantId];
            db.get(pickSql, pickParams, (pErr, job) => {
                if (pErr) {
                    logger.error('[mobile-adapter] install pending get:', pErr);
                    return res.status(500).json({ success: false, message: pErr.message });
                }
                if (!job) {
                    return res.status(404).json({ success: false, message: 'Tugas tidak ditemukan atau bukan milik Anda' });
                }
                const noteBlock = `[Pending — ${actorLabel}]\n${pendingReason}`;
                const newNotes = job.notes ? `${job.notes}\n\n${noteBlock}` : noteBlock;
                const wallNow = getLocalTimestamp();
                const updSql = isAdminTask
                    ? `UPDATE installation_jobs SET status = 'assigned', notes = ?, work_started_at = NULL, updated_at = ? WHERE id = ? AND tenant_id = ?`
                    : `UPDATE installation_jobs SET status = 'assigned', notes = ?, work_started_at = NULL, updated_at = ?,
                         assigned_technician_id = CASE
                            WHEN IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0') THEN ?
                            ELSE assigned_technician_id
                         END
                         WHERE id = ? AND ${sqlInstallationJobAccessibleByTech('installation_jobs')} AND tenant_id = ?`;
                const updParams = isAdminTask
                    ? [newNotes, wallNow, jobId, tenantId]
                    : [newNotes, wallNow, techId, jobId, techId, String(techId), tenantId];
                db.run(updSql, updParams, function (uErr) {
                    if (uErr) {
                        return res.status(500).json({ success: false, message: uErr.message });
                    }
                    if (this.changes === 0) {
                        return res.status(404).json({ success: false, message: 'Tugas tidak ditemukan atau bukan milik Anda' });
                    }
                    db.run(
                        `INSERT INTO installation_job_status_history (
                            job_id, old_status, new_status, changed_by_type, changed_by_id, notes
                        ) VALUES (?, ?, 'assigned', ?, ?, ?)`,
                        [jobId, job.status, histActorType, histActorId, pendingReason.slice(0, 500)],
                        (hErr) => {
                            if (hErr) {
                                logger.warn('[mobile-adapter] install pending history:', hErr.message);
                            }
                            if (notifyAdminProgress) pingInstallProgress();
                        }
                    );
                    return res.json({ success: true, message: 'Pending tersimpan; admin dapat melihat alasan di catatan job.' });
                });
            });
            return;
        }

        const rawNorm = String(status || '')
            .toLowerCase()
            .trim()
            .replace(/\s+/g, '_');
        let dbStatus = rawNorm;
        if (rawNorm === 'closed' || rawNorm === 'selesai') dbStatus = 'completed';
        else if (rawNorm === 'mulai' || rawNorm === 'in_progress' || rawNorm === 'start') dbStatus = 'in_progress';

        if (dbStatus === 'completed') {
            const completion_description = String(body.completion_description || '').trim();
            if (!completion_description) {
                return res.status(400).json({
                    success: false,
                    message: 'Deskripsi penyelesaian wajib diisi'
                });
            }
            const { lat: compLat, lng: compLng } = parseCompletionLatLng(body);
            const cableRaw = body.cable_length_m ?? body.install_cable_length_m;
            const cableM = parseFloat(cableRaw);
            let stickerPath = null;
            try {
                if (body.sticker_photo_base64 != null && String(body.sticker_photo_base64).trim() !== '') {
                    stickerPath = decodeAndSaveStickerPhoto(body.sticker_photo_base64);
                }
            } catch (se) {
                return res.status(400).json({ success: false, message: se.message || 'Foto stiker tidak valid' });
            }
            if (!Number.isFinite(cableM) || cableM < 0) {
                return res.status(400).json({
                    success: false,
                    message: 'Panjang kabel (meter) wajib diisi dengan angka valid'
                });
            }
            if (!stickerPath) {
                return res.status(400).json({
                    success: false,
                    message: 'Foto stiker belakang ONT wajib (kamera)'
                });
            }
            if (compLat == null || compLng == null) {
                return res.status(400).json({
                    success: false,
                    message: 'Tag lokasi wajib — ambil koordinat GPS sebelum selesai'
                });
            }

            let photoPath = null;
            if (body.completion_photo_base64 != null && String(body.completion_photo_base64).trim() !== '') {
                try {
                    photoPath = decodeAndSaveCompletionPhoto(body.completion_photo_base64);
                } catch (pe) {
                    return res.status(400).json({ success: false, message: pe.message || 'Foto tidak valid' });
                }
            }

            const installPickSql = isAdminTask
                ? `SELECT * FROM installation_jobs WHERE id = ? AND tenant_id = ?`
                : `SELECT * FROM installation_jobs WHERE id = ? AND ${sqlInstallationJobAccessibleByTech('installation_jobs')} AND tenant_id = ?`;
            const installPickParams = isAdminTask ? [jobId, tenantId] : [jobId, techId, String(techId), tenantId];

            db.get(
                installPickSql,
                installPickParams,
                (gErr, job) => {
                    if (gErr) {
                        logger.error('[mobile-adapter] install complete get:', gErr);
                        return res.status(500).json({ success: false, message: gErr.message });
                    }
                    if (!job) {
                        return res.status(404).json({ success: false, message: 'Tugas tidak ditemukan atau bukan milik Anda' });
                    }
                    const noteBlock =
                        `[Selesai — ${actorLabel}]\n${completion_description}` +
                        `\n📏 Kabel: ${cableM} m` +
                        (photoPath ? `\n📷 ${photoPath}` : '') +
                        `\n📷 Stiker ONT: ${stickerPath}`;
                    const newNotes = job.notes ? `${job.notes}\n\n${noteBlock}` : noteBlock;
                    const wd = clampWorkDurationSeconds(body.work_duration_seconds);

                    const setCols = [`status = 'completed'`];
                    const uParams = [];
                    if (!isAdminTask) {
                        setCols.push(
                            `assigned_technician_id = CASE WHEN IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0') THEN ? ELSE assigned_technician_id END`
                        );
                        uParams.push(techId);
                    }
                    setCols.push(
                        `notes = ?`,
                        `updated_at = datetime('now','localtime')`,
                        `install_cable_length_m = ?`,
                        `install_ont_sticker_photo_path = ?`
                    );
                    uParams.push(newNotes, cableM, stickerPath);
                    if (wd != null) {
                        setCols.push('work_duration_seconds = ?');
                        uParams.push(wd);
                    }
                    if (compLat != null && compLng != null) {
                        setCols.push('tech_completion_latitude = ?', 'tech_completion_longitude = ?');
                        uParams.push(compLat, compLng);
                        setCols.push('customer_latitude = ?', 'customer_longitude = ?');
                        uParams.push(compLat, compLng);
                    }
                    let updInstallSql = `UPDATE installation_jobs SET ${setCols.join(', ')} WHERE id = ? AND ${sqlInstallationJobAccessibleByTech('installation_jobs')} AND tenant_id = ?`;
                    if (isAdminTask) {
                        uParams.push(jobId, tenantId);
                        updInstallSql = `UPDATE installation_jobs SET ${setCols.join(', ')} WHERE id = ? AND tenant_id = ?`;
                    } else {
                        uParams.push(jobId, techId, String(techId), tenantId);
                    }

                    db.run(updInstallSql, uParams, async function (uErr) {
                            if (uErr) {
                                return res.status(500).json({ success: false, message: uErr.message });
                            }
                            if (this.changes === 0) {
                                return res.status(404).json({ success: false, message: 'Tugas tidak ditemukan atau bukan milik Anda' });
                            }
                            // Tag lokasi penyelesaian → latitude/longitude pelanggan (resolusi id dari customer_id atau nomor HP job)
                            if (compLat != null && compLng != null) {
                                const custDbId = await resolveCustomerIdFromInstallationJob(job);
                                if (custDbId) {
                                    await updateCustomerTagLocation(custDbId, compLat, compLng);
                                    await backfillInstallationJobCustomerId(jobId, custDbId);
                                } else {
                                    logger.warn(
                                        '[mobile-adapter] PSB selesai: tidak bisa memetakan pelanggan untuk update lokasi (customer_id & phone kosong/tidak cocok)'
                                    );
                                }
                            }
                            db.run(
                                `INSERT INTO installation_job_status_history (
                                    job_id, old_status, new_status, changed_by_type, changed_by_id, notes
                                ) VALUES (?, ?, 'completed', ?, ?, ?)`,
                                [jobId, job.status, histActorType, histActorId, completion_description.slice(0, 500)],
                                (histErr) => {
                                    if (histErr) {
                                        logger.warn('[mobile-adapter] install history:', histErr.message);
                                    }
                                    if (notifyAdminProgress) pingInstallProgress();
                                }
                            );
                            const phone = (job.customer_phone || '').replace(/\D/g, '');
                            res.json({ success: true, message: 'Instalasi diselesaikan' });

                            setImmediate(() => {
                                const { cleanupFieldCompletionImages } = require('../../utils/fieldCompletionStorage');
                                cleanupFieldCompletionImages({ aggressive: false, syncDb: true }).catch(() => {});
                            });

                            // WhatsApp jangan menahan respons API (koneksi WA bisa lama / timeout).
                            if (phone) {
                                const jobForWa = { ...job, customer_id: job.customer_id };
                                setImmediate(() => {
                                    (async () => {
                                        try {
                                            const whatsappNotifications = require('../../config/whatsapp-notifications');
                                            const waResult = await whatsappNotifications.sendWelcomeMessageOnInstallComplete(jobForWa);
                                            if (waResult && waResult.success && !waResult.skipped) {
                                                logger.info('[mobile-adapter] Welcome message terkirim setelah PSB selesai');
                                            } else if (waResult && waResult.skipped) {
                                                logger.info('[mobile-adapter] Welcome message dilewati:', waResult.reason);
                                            } else {
                                                logger.warn('[mobile-adapter] Welcome message gagal:', waResult?.error);
                                            }
                                        } catch (waErr) {
                                            logger.warn('[mobile-adapter] WA welcome pelanggan PSB (bg):', waErr.message || waErr);
                                        }
                                    })();
                                });
                            }
                            return;
                    });
                }
            );
            return;
        }

        if (dbStatus === 'in_progress') {
            // Pakai jam zona aplikasi (bukan SQLite datetime('now','localtime') = UTC) agar durasi di app mobile sinkron.
            const wallNow = getLocalTimestamp();
            const pickInProgSql = isAdminTask
                ? `SELECT id, status FROM installation_jobs WHERE id = ? AND tenant_id = ?`
                : `SELECT id, status FROM installation_jobs WHERE id = ? AND ${sqlInstallationJobAccessibleByTech('installation_jobs')} AND tenant_id = ?`;
            const pickInProgParams = isAdminTask ? [jobId, tenantId] : [jobId, techId, String(techId), tenantId];
            db.get(pickInProgSql, pickInProgParams, (gErr, jobRow) => {
                if (gErr) {
                    logger.error('[mobile-adapter] install in_progress pick:', gErr);
                    return res.status(500).json({ success: false, message: gErr.message });
                }
                if (!jobRow) {
                    return res.status(404).json({
                        success: false,
                        message: 'Tugas tidak ditemukan atau bukan milik Anda'
                    });
                }
                const oldSt = jobRow.status;
                const oldLower = String(oldSt || '').toLowerCase().trim();
                if (oldLower === 'in_progress') {
                    return res.json({ success: true, message: 'Status sudah sedang dikerjakan' });
                }
                // Cegah tugas yang sudah final (selesai/dibatalkan) dikembalikan ke "sedang dikerjakan"
                // oleh aksi "Mulai" — mis. teknisi membuka kembali tugas lama dari riwayat.
                // Jika perlu dikerjakan ulang, admin yang membuka kembali dari web.
                if (oldLower === 'completed' || oldLower === 'cancelled') {
                    return res.status(409).json({
                        success: false,
                        message: 'Tugas sudah selesai/dibatalkan dan tidak dapat dikerjakan ulang. Hubungi admin bila perlu dibuka kembali.'
                    });
                }
                const updInProgSql = isAdminTask
                    ? `UPDATE installation_jobs SET status = ?, updated_at = ?,
                     work_started_at = COALESCE(work_started_at, ?)
                     WHERE id = ? AND tenant_id = ?`
                    : `UPDATE installation_jobs SET status = ?, updated_at = ?,
                 work_started_at = COALESCE(work_started_at, ?),
                 assigned_technician_id = CASE
                    WHEN IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0') THEN ?
                    ELSE assigned_technician_id
                 END
                 WHERE id = ? AND ${sqlInstallationJobAccessibleByTech('installation_jobs')} AND tenant_id = ?`;
                const updInProgParams = isAdminTask
                    ? [dbStatus, wallNow, wallNow, jobId, tenantId]
                    : [dbStatus, wallNow, wallNow, techId, jobId, techId, String(techId), tenantId];
                db.run(updInProgSql, updInProgParams, function (uErr) {
                    if (uErr) {
                        return res.status(500).json({ success: false, message: uErr.message });
                    }
                    if (this.changes === 0) {
                        return res.status(404).json({
                            success: false,
                            message: 'Tugas tidak ditemukan atau bukan milik Anda'
                        });
                    }
                    let histType = isAdminTask ? 'admin' : 'technician';
                    let histId = isAdminTask ? 0 : actorHistoryId;
                    let histNotes = 'Pengerjaan di lapangan dimulai (admin).';
                    if (isAmTask) {
                        histType = histActorType;
                        histId = histActorId;
                        histNotes = `Pengerjaan di lapangan dimulai oleh ${actorLabel}.`;
                    } else if (!isAdminTask) {
                        if (oldLower === 'assigned') {
                            histNotes =
                                'Tugas dijalankan kembali di lapangan (app teknisi) — dilanjutkan setelah pending / jeda.';
                        } else if (oldLower === 'scheduled') {
                            histNotes = 'Tugas mulai dikerjakan di lapangan (app teknisi).';
                        } else {
                            histNotes = `Pengerjaan dilanjutkan ke sedang dikerjakan (app teknisi). Status sebelumnya: ${oldSt || '-'}.`;
                        }
                    }
                    db.run(
                        `INSERT INTO installation_job_status_history (
                            job_id, old_status, new_status, changed_by_type, changed_by_id, notes
                        ) VALUES (?, ?, ?, ?, ?, ?)`,
                        [jobId, oldSt, dbStatus, histType, histId, histNotes],
                        (hErr) => {
                            if (hErr) {
                                logger.warn('[mobile-adapter] install in_progress history:', hErr.message);
                            }
                            if (notifyAdminProgress) pingInstallProgress();
                            res.json({ success: true, message: 'Status diperbarui' });
                        }
                    );
                });
            });
            return;
        }

        if (isAdminTask) {
            const wallNow = getLocalTimestamp();
            db.run(
                `UPDATE installation_jobs SET status = ?, updated_at = ?
             WHERE id = ? AND tenant_id = ?`,
                [dbStatus, wallNow, jobId, tenantId],
                function (err) {
                    if (err) {
                        return res.status(500).json({ success: false, message: err.message });
                    }
                    if (this.changes === 0) {
                        return res.status(404).json({
                            success: false,
                            message: 'Tugas tidak ditemukan atau bukan milik Anda'
                        });
                    }
                    res.json({ success: true, message: 'Status diperbarui' });
                }
            );
            return;
        }

        const wallNowOther = getLocalTimestamp();
        db.run(
            `UPDATE installation_jobs SET status = ?, updated_at = ?,
             assigned_technician_id = CASE
                WHEN IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0') THEN ?
                ELSE assigned_technician_id
             END,
             work_started_at = CASE
                WHEN ? = 'in_progress' THEN COALESCE(work_started_at, ?)
                ELSE work_started_at
             END
             WHERE id = ? AND ${sqlInstallationJobAccessibleByTech('installation_jobs')} AND tenant_id = ?`,
            [dbStatus, wallNowOther, techId, dbStatus, wallNowOther, jobId, techId, String(techId), tenantId],
            function (err) {
                if (err) {
                    return res.status(500).json({ success: false, message: err.message });
                }
                if (this.changes === 0) {
                    return res.status(404).json({
                        success: false,
                        message: 'Tugas tidak ditemukan atau bukan milik Anda'
                    });
                }
                db.run(
                    `INSERT INTO installation_job_status_history (
                        job_id, old_status, new_status, changed_by_type, changed_by_id, notes
                    ) VALUES (?, ?, ?, 'technician', ?, ?)`,
                    [jobId, null, dbStatus, actorHistoryId, 'Update status dari app teknisi'],
                    (hErr) => {
                        if (hErr) logger.warn('[mobile-adapter] install other history:', hErr.message);
                    }
                );
                pingInstallProgress();
                res.json({ success: true, message: 'Status diperbarui' });
            }
        );
        return;
    }

    if (type === 'TR') {
        if (rawStatus === 'pending' || rawStatus === 'ditunda') {
            const pendingReason = String(body.pending_reason || body.reason || '').trim();
            if (pendingReason.length < 8) {
                return res.status(400).json({
                    success: false,
                    message: 'Alasan pending wajib diisi (minimal 8 karakter)'
                });
            }
            const trAccessSql = isAdminTask
                ? `SELECT id FROM trouble_reports WHERE id = ? AND tenant_id = ?`
                : `SELECT id FROM trouble_reports
                 WHERE id = ?
                   AND tenant_id = ?
                   AND (
                        assigned_technician_id = ?
                        OR CAST(assigned_technician_id AS TEXT) = ?
                        OR IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0')
                   )`;
            const trAccessParams = isAdminTask ? [id, tenantId] : [id, tenantId, techId, String(techId)];
            db.get(trAccessSql, trAccessParams, async (aErr, row) => {
                if (aErr) {
                    logger.error('[mobile-adapter] TR pending access:', aErr);
                    return res.status(500).json({ success: false, message: aErr.message });
                }
                if (!row) {
                    return res.status(404).json({ success: false, message: 'Tiket tidak ditemukan atau bukan milik Anda' });
                }
                try {
                    const { updateTroubleReportStatus } = require('../../config/troubleReport');
                    await updateTroubleReportStatus(
                        id,
                        'open',
                        `[Pending — ${actorLabel}]\n${pendingReason}`,
                        {},
                        false
                    );
                    await new Promise((resolve, reject) => {
                        const wallNow = getLocalTimestamp();
                        db.run(
                            'UPDATE trouble_reports SET work_started_at = NULL, updated_at = ? WHERE id = ? AND tenant_id = ?',
                            [wallNow, id, tenantId],
                            (e2) => (e2 ? reject(e2) : resolve())
                        );
                    });
                    return res.json({ success: true, message: 'Pending tersimpan; admin melihat alasan di riwayat tiket.' });
                } catch (e) {
                    logger.error('[mobile-adapter] TR pending:', e);
                    return res.status(500).json({
                        success: false,
                        message: e.message || 'Gagal menyimpan pending'
                    });
                }
            });
            return;
        }

        let dbStatus = rawStatus;
        if (rawStatus === 'selesai' || rawStatus === 'closed' || rawStatus === 'completed') {
            dbStatus = 'resolved';
        } else if (rawStatus === 'mulai' || rawStatus === 'in_progress' || rawStatus === 'start') {
            dbStatus = 'in_progress';
        }

        function done(err) {
            if (err) {
                return res.status(500).json({ success: false, message: err.message });
            }
            if (this.changes === 0) {
                return res.status(404).json({ success: false, message: 'Tiket tidak ditemukan atau bukan milik Anda' });
            }
            try {
                const { flagTroubleProgressUpdated } = require('../../config/troubleReport');
                flagTroubleProgressUpdated(id).catch(() => {});
            } catch (_) {}
            res.json({ success: true, message: 'Status diperbarui' });
        }

        if (dbStatus === 'in_progress') {
            const wallNow = getLocalTimestamp();
            // Cegah tiket yang sudah final (resolved/closed) dikembalikan ke in_progress
            // oleh aksi "Mulai" — mis. teknisi membuka kembali tiket lama dari riwayat.
            const trGuardSql = isAdminTask
                ? `SELECT status FROM trouble_reports WHERE id = ? AND tenant_id = ?`
                : `SELECT status FROM trouble_reports
                     WHERE id = ?
                       AND tenant_id = ?
                       AND (
                            assigned_technician_id = ?
                            OR CAST(assigned_technician_id AS TEXT) = ?
                            OR IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0')
                       )`;
            const trGuardParams = isAdminTask
                ? [id, tenantId]
                : [id, tenantId, techId, String(techId)];
            db.get(trGuardSql, trGuardParams, (gErr, trRow) => {
                if (gErr) {
                    return res.status(500).json({ success: false, message: gErr.message });
                }
                if (!trRow) {
                    return res.status(404).json({ success: false, message: 'Tiket tidak ditemukan atau bukan milik Anda' });
                }
                const trOld = String(trRow.status || '').toLowerCase().trim();
                if (trOld === 'resolved' || trOld === 'closed') {
                    return res.status(409).json({
                        success: false,
                        message: 'Tiket sudah selesai/ditutup dan tidak dapat dikerjakan ulang. Hubungi admin bila perlu dibuka kembali.'
                    });
                }
                if (isAdminTask) {
                    db.run(
                        `UPDATE trouble_reports SET status = ?, updated_at = ?,
                         work_started_at = COALESCE(work_started_at, ?)
                         WHERE id = ? AND tenant_id = ?`,
                        [dbStatus, wallNow, wallNow, id, tenantId],
                        function onAdminStart(err) {
                            if (!err && this.changes > 0 && isAmTask) {
                                const { updateTroubleReportStatus } = require('../../config/troubleReport');
                                updateTroubleReportStatus(
                                    id,
                                    dbStatus,
                                    `[Mulai dikerjakan — ${actorLabel}]`,
                                    {},
                                    false
                                ).catch((e) => logger.warn('[mobile-adapter] TR start note:', e.message || e));
                            }
                            done.call(this, err);
                        }
                    );
                    return;
                }
                db.run(
                    `UPDATE trouble_reports SET status = ?, updated_at = ?,
                     work_started_at = COALESCE(work_started_at, ?),
                     assigned_technician_id = CASE
                        WHEN IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0') THEN ?
                        ELSE assigned_technician_id
                     END
                     WHERE id = ?
                       AND tenant_id = ?
                       AND (
                            assigned_technician_id = ?
                            OR CAST(assigned_technician_id AS TEXT) = ?
                            OR IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0')
                       )`,
                    [dbStatus, wallNow, wallNow, techId, id, tenantId, techId, String(techId)],
                    done
                );
            });
            return;
        }

        if (dbStatus === 'resolved' || dbStatus === 'closed') {
            const completion_description = String(body.completion_description || '').trim();
            if (!completion_description) {
                return res.status(400).json({
                    success: false,
                    message: 'Deskripsi penyelesaian wajib diisi'
                });
            }
            let photoPath = null;
            try {
                photoPath = decodeAndSaveCompletionPhoto(body.completion_photo_base64);
            } catch (pe) {
                return res.status(400).json({ success: false, message: pe.message || 'Foto tidak valid' });
            }

            const trPickSql = isAdminTask
                ? `SELECT id FROM trouble_reports WHERE id = ? AND tenant_id = ?`
                : `SELECT id FROM trouble_reports
                 WHERE id = ?
                   AND tenant_id = ?
                   AND (
                        assigned_technician_id = ?
                        OR CAST(assigned_technician_id AS TEXT) = ?
                        OR IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0')
                   )`;
            const trPickParams = isAdminTask ? [id, tenantId] : [id, tenantId, techId, String(techId)];

            db.get(trPickSql, trPickParams, (qErr, row) => {
                    if (qErr) {
                        return res.status(500).json({ success: false, message: qErr.message });
                    }
                    if (!row) {
                        return res.status(404).json({ success: false, message: 'Tiket tidak ditemukan atau bukan milik Anda' });
                    }
                    (async () => {
                        try {
                            const { updateTroubleReportStatus } = require('../../config/troubleReport');
                            let noteText = isAmTask
                                ? `[Penyelesaian — ${actorLabel}]\n${completion_description}`
                                : `[Penyelesaian teknisi]\n${completion_description}`;
                            if (photoPath) noteText += `\n📷 ${photoPath}`;
                            await updateTroubleReportStatus(id, 'resolved', noteText, {}, true);
                            const wd = clampWorkDurationSeconds(body.work_duration_seconds);
                            if (wd != null) {
                                await new Promise((resolve, reject) => {
                                    db.run(
                                        'UPDATE trouble_reports SET work_duration_seconds = ? WHERE id = ? AND tenant_id = ?',
                                        [wd, id, tenantId],
                                        (e2) => (e2 ? reject(e2) : resolve())
                                    );
                                });
                            }
                            res.json({ success: true, message: 'Tiket diselesaikan' });
                        } catch (e) {
                            logger.error('[mobile-adapter] TR resolve:', e);
                            res.status(500).json({
                                success: false,
                                message: e.message || 'Gagal menyelesaikan tiket'
                            });
                        }
                    })();
                }
            );
            return;
        }

        if (isAdminTask) {
            const wallNow = getLocalTimestamp();
            db.run(
                `UPDATE trouble_reports
             SET status = ?, updated_at = ?
             WHERE id = ? AND tenant_id = ?`,
                [dbStatus, wallNow, id, tenantId],
                done
            );
            return;
        }

        const wallNow = getLocalTimestamp();
        db.run(
            `UPDATE trouble_reports
             SET status = ?, updated_at = ?,
                 assigned_technician_id = CASE
                    WHEN IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0') THEN ?
                    ELSE assigned_technician_id
                 END
             WHERE id = ?
               AND tenant_id = ?
               AND (
                    assigned_technician_id = ?
                    OR CAST(assigned_technician_id AS TEXT) = ?
                    OR IFNULL(TRIM(CAST(assigned_technician_id AS TEXT)), '') IN ('', '0')
               )`,
            [dbStatus, wallNow, techId, id, tenantId, techId, String(techId)],
            done
        );
        return;
    }

    res.status(400).json({ success: false, message: 'Tipe tugas tidak dikenal' });
});

/** Notifikasi PSB / tiket hanya tampil bila tugasnya milik tenant aktif (2 parameter: tenantId, tenantId). */
function sqlTechnicianNotificationTenantScope(alias) {
    return ` AND (
        UPPER(TRIM(${alias}.kind)) NOT IN ('TR', 'INSTALL')
        OR (UPPER(TRIM(${alias}.kind)) = 'TR' AND EXISTS (
            SELECT 1 FROM trouble_reports ntr
            WHERE ntr.id = ${alias}.ref_id AND ntr.tenant_id = ?))
        OR (UPPER(TRIM(${alias}.kind)) = 'INSTALL' AND EXISTS (
            SELECT 1 FROM installation_jobs nij
            WHERE nij.id = CAST(${alias}.ref_id AS INTEGER) AND nij.tenant_id = ?))
    )`;
}

// --- Notifikasi tugas (admin → teknisi, in-app + badge di mobile) ---
router.get('/notifications', verifyToken, requireTechnician, (req, res) => {
    // Dipisah dari SKIP_HEAVY supaya bisa di-on mipil (tanpa menghidupkan monitor PPPoE).
    if (String(process.env.SKIP_MOBILE_NOTIFICATIONS || '').trim() === '1') {
        return res.json({ success: true, paused: true, data: { items: [], unread_count: 0 } });
    }
    const roleNt = req.user && req.user.role;
    if (roleNt === 'admin') {
        return res.json({ success: true, data: { items: [], unread_count: 0 } });
    }
    if (roleNt === 'area_manager') {
        return areaManagerField.notifications.list(req, res);
    }
    const techId = parseTechnicianId(req);
    if (!techId) {
        return res.status(400).json({ success: false, message: 'ID teknisi tidak valid' });
    }
    const limit = Math.min(40, Math.max(1, parseInt(req.query.limit, 10) || 30));
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const cacheKey = `tech:${tenantId}:${techId}:${limit}`;
    const cached = getNotifCache(cacheKey);
    if (cached) return res.json(cached);

    const tenantScope = sqlTechnicianNotificationTenantScope('technician_field_notifications');
    const tenantParams = [tenantId, tenantId];

    db.get(
        `SELECT COUNT(*) AS c FROM technician_field_notifications
         WHERE technician_id = ? AND read_at IS NULL${tenantScope}`,
        [techId, ...tenantParams],
        (e1, countRow) => {
            if (e1) {
                logger.error('[mobile-adapter] notifications count:', e1);
                return res.status(500).json({ success: false, message: e1.message });
            }
            const unread_count = countRow ? countRow.c : 0;
            db.all(
                `SELECT id, technician_id, kind, ref_id, title, body, read_at, created_at
                 FROM technician_field_notifications
                 WHERE technician_id = ?${tenantScope}
                 ORDER BY datetime(created_at) DESC
                 LIMIT ?`,
                [techId, ...tenantParams, limit],
                (e2, rows) => {
                    if (e2) {
                        logger.error('[mobile-adapter] notifications list:', e2);
                        return res.status(500).json({ success: false, message: e2.message });
                    }
                    const items = (rows || []).map((r) => ({
                        id: r.id,
                        kind: r.kind,
                        ref_id: r.ref_id,
                        title: r.title,
                        body: r.body,
                        read_at: r.read_at,
                        created_at: r.created_at,
                        unread: !r.read_at
                    }));
                    const payload = { success: true, data: { items, unread_count } };
                    setNotifCache(cacheKey, payload);
                    res.json(payload);
                }
            );
        }
    );
});

router.post('/notifications/:notifId/read', verifyToken, requireTechnician, (req, res) => {
    const roleNt = req.user && req.user.role;
    if (roleNt === 'admin') {
        return res.json({ success: true, message: 'Ditandai dibaca' });
    }
    if (roleNt === 'area_manager') {
        return areaManagerField.notifications.markRead(req, res);
    }
    const techId = parseTechnicianId(req);
    const nid = parseInt(req.params.notifId, 10);
    if (!techId || !Number.isFinite(nid)) {
        return res.status(400).json({ success: false, message: 'Data tidak valid' });
    }
    db.run(
        `UPDATE technician_field_notifications SET read_at = datetime('now','localtime')
         WHERE id = ? AND technician_id = ?`,
        [nid, techId],
        function (err) {
            if (err) {
                return res.status(500).json({ success: false, message: err.message });
            }
            if (this.changes === 0) {
                return res.status(404).json({ success: false, message: 'Notifikasi tidak ditemukan' });
            }
            res.json({ success: true, message: 'Ditandai dibaca' });
        }
    );
});

router.post('/notifications/read-all', verifyToken, requireTechnician, (req, res) => {
    const roleNt = req.user && req.user.role;
    if (roleNt === 'admin') {
        return res.json({ success: true, message: 'Semua ditandai dibaca', updated: 0 });
    }
    if (roleNt === 'area_manager') {
        return areaManagerField.notifications.markAllRead(req, res);
    }
    const techId = parseTechnicianId(req);
    if (!techId) {
        return res.status(400).json({ success: false, message: 'ID teknisi tidak valid' });
    }
    db.run(
        `UPDATE technician_field_notifications SET read_at = datetime('now','localtime')
         WHERE technician_id = ? AND read_at IS NULL`,
        [techId],
        function (err) {
            if (err) {
                return res.status(500).json({ success: false, message: err.message });
            }
            res.json({ success: true, message: 'Semua ditandai dibaca', updated: this.changes });
        }
    );
});

// --- ODP / jaringan ---
router.get('/odps', verifyToken, allowFieldOps, (req, res) => {
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    const includeAll = String(req.query.all || '').trim() === '1';
    const sql = includeAll
        ? `SELECT id, name, code, latitude, longitude, status, capacity, used_ports, address, parent_odp_id
           FROM odps
           WHERE tenant_id = ?
           ORDER BY name`
        : `SELECT id, name, code, latitude, longitude, status, capacity, used_ports, address, parent_odp_id
           FROM odps
           WHERE tenant_id = ?
             AND latitude IS NOT NULL AND longitude IS NOT NULL
           ORDER BY name`;
    db.all(
        sql,
        [tenantId],
        (err, rows) => {
            if (err) {
                return res.status(500).json({ success: false, message: err.message });
            }
            const data = (rows || []).map((r) => ({
                ...r,
                latitude: r.latitude != null && r.latitude !== '' ? parseFloat(r.latitude) : null,
                longitude: r.longitude != null && r.longitude !== '' ? parseFloat(r.longitude) : null
            }));
            res.json({ success: true, data });
        }
    );
});

// Network map payload for mobile (customers + ODP + cable routes + backbone)
router.get('/network-map', verifyToken, requireTechnician, async (req, res) => {
    try {
        const tenantId = resolveReqTenantId(req);
        if (tenantId == null) {
            return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
        }

        const odps = await new Promise((resolve, reject) => {
            db.all(
                `SELECT id, name, code, latitude, longitude, status, capacity, used_ports, address, parent_odp_id
                 FROM odps
                 WHERE tenant_id = ?
                   AND latitude IS NOT NULL AND longitude IS NOT NULL`,
                [tenantId],
                (err, rows) => (err ? reject(err) : resolve(rows || []))
            );
        });

        const amAreas = getMobileAreaManagerAreaIds(req);
        const mapCustomerScope = amAreas !== null ? ` AND ${sqlAreaManagerCustomerScope('c', amAreas)}` : '';

        const customers = await new Promise((resolve, reject) => {
            db.all(
                `SELECT c.id, c.name, c.phone, c.status, c.latitude, c.longitude, c.odp_id, c.pppoe_username, c.username
                 FROM customers c
                 WHERE c.tenant_id = ?
                   AND c.latitude IS NOT NULL AND c.longitude IS NOT NULL${mapCustomerScope}`,
                [tenantId],
                (err, rows) => (err ? reject(err) : resolve(rows || []))
            );
        });

        const cableRoutes = await new Promise((resolve, reject) => {
            db.all(
                `SELECT cr.id, cr.customer_id, cr.odp_id, cr.status, cr.cable_type, cr.cable_length,
                        c.name AS customer_name, c.latitude AS customer_lat, c.longitude AS customer_lng,
                        o.name AS odp_name, o.latitude AS odp_lat, o.longitude AS odp_lng
                 FROM cable_routes cr
                 JOIN customers c ON c.id = cr.customer_id
                 JOIN odps o ON o.id = cr.odp_id
                 WHERE c.tenant_id = ?
                   AND o.tenant_id = ?
                   AND c.latitude IS NOT NULL AND c.longitude IS NOT NULL
                   AND o.latitude IS NOT NULL AND o.longitude IS NOT NULL${mapCustomerScope}`,
                [tenantId, tenantId],
                (err, rows) => (err ? reject(err) : resolve(rows || []))
            );
        });

        const backbone = await new Promise((resolve, reject) => {
            db.all(
                `SELECT oc.id, oc.from_odp_id, oc.to_odp_id, oc.connection_type, oc.status, oc.cable_length,
                        fo.name AS from_name, fo.latitude AS from_lat, fo.longitude AS from_lng,
                        to2.name AS to_name, to2.latitude AS to_lat, to2.longitude AS to_lng
                 FROM odp_connections oc
                 JOIN odps fo ON fo.id = oc.from_odp_id
                 JOIN odps to2 ON to2.id = oc.to_odp_id
                 WHERE fo.tenant_id = ?
                   AND to2.tenant_id = ?
                   AND fo.latitude IS NOT NULL AND fo.longitude IS NOT NULL
                   AND to2.latitude IS NOT NULL AND to2.longitude IS NOT NULL`,
                [tenantId, tenantId],
                (err, rows) => (err ? reject(err) : resolve(rows || []))
            );
        });

        // Garis backbone kuning di app teknisi: dari odp_connections di atas.
        // Parent ODP di admin hanya mengisi odps.parent_odp_id — tanpa baris odp_connections garis tidak muncul.
        // Tambahkan segmen parent→child bila belum ada koneksi eksplisit antara pasangan tersebut (dua arah).
        const backboneFromParent = await new Promise((resolve, reject) => {
            db.all(
                `SELECT
                    ('hier:' || child.id) AS id,
                    child.parent_odp_id AS from_odp_id,
                    child.id AS to_odp_id,
                    'hierarchy' AS connection_type,
                    'active' AS status,
                    NULL AS cable_length,
                    p.name AS from_name,
                    p.latitude AS from_lat,
                    p.longitude AS from_lng,
                    child.name AS to_name,
                    child.latitude AS to_lat,
                    child.longitude AS to_lng
                 FROM odps child
                 INNER JOIN odps p ON p.id = child.parent_odp_id
                 WHERE child.tenant_id = ?
                   AND p.tenant_id = ?
                   AND child.parent_odp_id IS NOT NULL
                   AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL
                   AND child.latitude IS NOT NULL AND child.longitude IS NOT NULL
                   AND NOT EXISTS (
                       SELECT 1 FROM odp_connections oc2
                       WHERE (oc2.from_odp_id = child.parent_odp_id AND oc2.to_odp_id = child.id)
                          OR (oc2.from_odp_id = child.id AND oc2.to_odp_id = child.parent_odp_id)
                   )`,
                [tenantId, tenantId],
                (err, rows) => (err ? reject(err) : resolve(rows || []))
            );
        });

        const backboneMerged = backbone.concat(backboneFromParent);

        let onlineLoginSet = new Set();
        let pppoeUptimeByLogin = Object.create(null);
        // Probe andal? Kalau gagal/timeout/empty di rem SKIP_HEAVY → jangan warnai semua merah.
        let pppoeProbeOk = false;
        try {
            const { getActivePppoeLoginNamesSetWithUptimeMap } = require('../../config/mikrotik');
            const batch = await withTimeout(
                getActivePppoeLoginNamesSetWithUptimeMap({
                    maxWaitMs: 9000,
                    mikrotikTimeoutMs: 9000,
                    // Peta butuh status asli: scan /ppp/active meski rem SKIP_HEAVY aktif.
                    skipMikrotik: false,
                    forceRefresh: true
                }),
                MIKROTIK_NETWORK_MAP_TIMEOUT_MS,
                'MikroTik PPPoE'
            );
            onlineLoginSet = batch.names || new Set();
            pppoeUptimeByLogin = batch.uptimeByLogin || Object.create(null);
            // ok=false / 0 sesi setelah scan paksa → jangan merah massal.
            pppoeProbeOk = batch.ok === true && onlineLoginSet.size > 0;
            if (!pppoeProbeOk) {
                logger.warn(
                    `[mobile-adapter] network-map PPPoE probe tidak andal (ok=${batch.ok}, size=${onlineLoginSet.size}) — status down ditahan`
                );
            } else {
                logger.info(
                    `[mobile-adapter] network-map PPPoE online=${onlineLoginSet.size}`
                );
            }
        } catch (e) {
            logger.warn('[mobile-adapter] network-map PPPoE batch:', e.message || e);
            pppoeProbeOk = false;
        }
        const enrichedCustomers = (customers || []).map((r) => {
            const login =
                (r.pppoe_username && String(r.pppoe_username).trim()) ||
                (r.username && String(r.username).trim()) ||
                '';
            let pppoeActive = null;
            if (login && pppoeProbeOk) {
                const loginKey = String(login).toLowerCase();
                pppoeActive = onlineLoginSet.has(loginKey) || onlineLoginSet.has(login);
            }
            // Hanya tandai down jika probe sukses dan login jelas tidak di sesi aktif.
            const networkDown = pppoeProbeOk && pppoeActive === false;
            const uptimeDisplay =
                login && pppoeActive === true
                    ? pppoeUptimeByLogin[String(login).toLowerCase()] || null
                    : null;
            return {
                ...sqliteJsonSafeRow(r),
                pppoe_active: pppoeActive,
                network_down: networkDown,
                down_reason: networkDown
                    ? 'PPPoE inactive'
                    : !pppoeProbeOk && login
                      ? 'PPPoE status unknown'
                      : null,
                pppoe_uptime_display: uptimeDisplay
            };
        });

        const downCustomerIdSet = new Set(
            enrichedCustomers.filter((c) => c.network_down === true).map((c) => Number(c.id))
        );

        res.json({
            success: true,
            data: {
                odps: odps.map((r) => ({
                    ...r,
                    latitude: parseFloat(r.latitude),
                    longitude: parseFloat(r.longitude)
                })),
                customers: enrichedCustomers.map((r) => ({
                    ...r,
                    latitude: parseFloat(r.latitude),
                    longitude: parseFloat(r.longitude)
                })),
                cableRoutes: cableRoutes.map((r) => ({
                    ...r,
                    status:
                        r.status === 'connected' && downCustomerIdSet.has(Number(r.customer_id))
                            ? 'disconnected'
                            : r.status,
                    network_down: downCustomerIdSet.has(Number(r.customer_id)),
                    customer_lat: parseFloat(r.customer_lat),
                    customer_lng: parseFloat(r.customer_lng),
                    odp_lat: parseFloat(r.odp_lat),
                    odp_lng: parseFloat(r.odp_lng)
                })),
                backbone: backboneMerged.map((r) => ({
                    ...r,
                    from_lat: parseFloat(r.from_lat),
                    from_lng: parseFloat(r.from_lng),
                    to_lat: parseFloat(r.to_lat),
                    to_lng: parseFloat(r.to_lng)
                }))
            }
        });
    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message || 'Gagal memuat data network map'
        });
    }
});

router.get('/network-status', verifyToken, requireTechnician, async (req, res) => {
    try {
        // Ikuti SKIP_DASHBOARD_MIKROTIK saja (bukan SKIP_HEAVY) agar kartu NAS/ether1-ISP di APK bisa hidup.
        if (String(process.env.SKIP_DASHBOARD_MIKROTIK || '').trim() === '1') {
            return res.json({
                success: true,
                paused: true,
                data: { routers: [], auth_mode: null, preferred_interface: null, message: 'network-status di-pause sementara' }
            });
        }
        const {
            getUserAuthModeAsync,
            getMikrotikConnectionForRouter
        } = require('../../config/mikrotik');
        const authMode = await getUserAuthModeAsync();
        // Preferensi dari query / settings — akan di-resolve ke nama nyata di MikroTik.
        const preferredInterface = String(
            req.query.interface || getSetting('main_interface', 'SFP+1') || 'SFP+1'
        ).trim();

        const _rt2 = billingManager._tenantWhere('');
        const _rt2Where = _rt2.sql ? ` WHERE tenant_id = ${parseInt(_rt2.params[0], 10)}` : '';
        const routers = await new Promise((resolve, reject) => {
            db.all(
                `SELECT *
                 FROM routers${_rt2Where}
                 ORDER BY id ASC`,
                [],
                (err, rows) => {
                    if (err) return reject(err);
                    resolve(Array.isArray(rows) ? rows : []);
                }
            );
        });

        const routerRows = routers.length
            ? routers
            : [{ id: 'default', name: 'Mikrotik Default', nas_ip: null, nas_identifier: null }];

        const bitsToMbps = (bits) => {
            const n = Number(bits);
            if (!Number.isFinite(n) || n <= 0) return 0;
            return parseFloat((n / 1000000).toFixed(2));
        };

        const normalizeIfaceKey = (name) =>
            String(name || '')
                .trim()
                .toLowerCase()
                .replace(/\s+/g, '')
                .replace(/sfp-sfpplus/g, 'sfp+')
                .replace(/sfpplus/g, 'sfp+');

        /** Alias umum setting lama → nama nyata RouterOS (CRS/x86 sering SFP+1). */
        const ifaceAliasCandidates = (preferred) => {
            const p = String(preferred || '').trim();
            const key = normalizeIfaceKey(p);
            const out = [];
            const add = (v) => {
                if (v && !out.includes(v)) out.push(v);
            };
            add(p);
            // ether1 dulu, SFP cadangan — di Merden dll. ISP = ether1;
            // di Dell (tanpa ether1-ISP / ether1 ambigu) baru jatuh ke SFP+1.
            if (key === 'ether1-isp' || key === 'ether1' || (key.includes('isp') && key.includes('ether1'))) {
                add('ether1-ISP');
                add('ether1');
                add('SFP+1');
                add('sfp-sfpplus1');
            }
            if (key === 'sfp-sfpplus1' || key === 'sfp+1' || key === 'sfpplus1') {
                add('SFP+1');
                add('sfp-sfpplus1');
                add('sfpplus1');
            }
            if (key === 'sfp-sfpplus2' || key === 'sfp+2' || key === 'sfpplus2') {
                add('SFP+2');
                add('sfp-sfpplus2');
            }
            return out;
        };

        const resolveExistingInterface = async (conn, preferred) => {
            let names = [];
            try {
                const ifaces = await conn.write('/interface/print');
                names = (Array.isArray(ifaces) ? ifaces : [])
                    .map((i) => (i && i.name != null ? String(i.name).trim() : ''))
                    .filter((n) => n && !n.startsWith('<'));
            } catch (e) {
                logger.warn('[mobile-adapter] network-status interface list:', e.message || e);
                return preferred;
            }
            if (!names.length) return preferred;

            const byKey = new Map();
            for (const n of names) byKey.set(normalizeIfaceKey(n), n);

            for (const cand of ifaceAliasCandidates(preferred)) {
                const hit = byKey.get(normalizeIfaceKey(cand));
                if (hit) return hit;
            }

            // Fallback: fisik SFP/ether — ikut preferensi (ether1-ISP → ether dulu).
            const physical = names.filter((n) => {
                const k = n.toLowerCase();
                return k.startsWith('sfp') || /^ether\d+/i.test(n);
            });
            const sfp = physical.find((n) => /^sfp\+/i.test(n) || /^sfp-sfpplus/i.test(n));
            const eth = physical.find((n) => /^ether\d+/i.test(n));
            const wantEther =
                normalizeIfaceKey(preferred).includes('ether') ||
                normalizeIfaceKey(preferred).includes('isp');
            if (wantEther) return eth || sfp || physical[0] || preferred;
            return sfp || eth || physical[0] || preferred;
        };

        const readMainInterfaceMbps = async (conn, preferredIface) => {
            if (!conn) return { rx_mbps: 0, tx_mbps: 0, interface: preferredIface || null };
            const resolved = await resolveExistingInterface(conn, preferredIface);
            const tryNames = [...new Set([resolved, ...ifaceAliasCandidates(preferredIface)])];
            let lastError = null;
            let zeroHit = null;
            for (const ifaceName of tryNames) {
                try {
                    const monitor = await conn.write('/interface/monitor-traffic', [
                        `=interface=${ifaceName}`,
                        '=once='
                    ]);
                    const m = monitor && monitor[0] ? monitor[0] : null;
                    if (!m) continue;
                    const hit = {
                        rx_mbps: bitsToMbps(m['rx-bits-per-second']),
                        tx_mbps: bitsToMbps(m['tx-bits-per-second']),
                        interface: ifaceName
                    };
                    // 0/0: coba kandidat lain dulu (mis. sfp kosong, ether1 aktif).
                    if ((hit.rx_mbps > 0 || hit.tx_mbps > 0) || tryNames.length === 1) {
                        return hit;
                    }
                    if (!zeroHit) zeroHit = hit;
                } catch (e) {
                    lastError = e;
                }
            }
            if (zeroHit) return zeroHit;
            logger.warn(
                `[mobile-adapter] network-status traffic ${preferredIface}→${resolved}:`,
                (lastError && lastError.message) || lastError || 'no data'
            );
            return {
                rx_mbps: 0,
                tx_mbps: 0,
                interface: resolved || preferredIface,
                error: lastError ? lastError.message || String(lastError) : 'Interface tidak terbaca'
            };
        };

        const routerStats = await Promise.all(
            routerRows.map(async (r) => {
                const name = r.name || r.nas_identifier || r.nas_ip || `Router ${r.id}`;
                try {
                    const connPromise = getMikrotikConnectionForRouter(r);
                    // 1.5s terlalu ketat — Dell sering sehat tapi kena race → false offline + backoff.
                    const conn = await Promise.race([
                        connPromise,
                        new Promise((_, reject) =>
                            setTimeout(() => reject(new Error('network-status connect timeout')), 8000)
                        ),
                    ]);
                    if (!conn) {
                        return {
                            id: r.id,
                            name,
                            active: 0,
                            offline: 0,
                            total: 0,
                            status: 'offline',
                            main_interface: preferredInterface,
                            rx_mbps: 0,
                            tx_mbps: 0,
                            error: 'Koneksi router gagal'
                        };
                    }
                    const [actives, secrets, traffic] = await Promise.all([
                        conn.write('/ppp/active/print'),
                        conn.write('/ppp/secret/print'),
                        readMainInterfaceMbps(conn, preferredInterface)
                    ]);
                    const activeCount = Array.isArray(actives) ? actives.length : 0;
                    const totalSecrets = Array.isArray(secrets) ? secrets.length : 0;
                    // RADIUS / secret lokal sedikit: jangan tampilkan 264/6 — total ≥ active.
                    const totalCount = Math.max(totalSecrets, activeCount);
                    return {
                        id: r.id,
                        name,
                        active: activeCount,
                        offline: Math.max(totalCount - activeCount, 0),
                        total: totalCount,
                        main_interface: traffic.interface || preferredInterface,
                        // Mbps rate interface utama saja (sama rumus web: bits/s / 1e6)
                        rx_mbps: Number(traffic.rx_mbps) || 0,
                        tx_mbps: Number(traffic.tx_mbps) || 0,
                        status: 'online'
                    };
                } catch (e) {
                    logger.warn('[mobile-adapter] network-status router failed:', e.message || e);
                    return {
                        id: r.id,
                        name,
                        active: 0,
                        offline: 0,
                        total: 0,
                        main_interface: preferredInterface,
                        rx_mbps: 0,
                        tx_mbps: 0,
                        status: 'offline',
                        error: (e && e.message) ? e.message : 'Router tidak merespons'
                    };
                }
            })
        );

        const summary = routerStats.reduce(
            (acc, item) => {
                acc.active += Number(item.active) || 0;
                acc.offline += Number(item.offline) || 0;
                acc.total += Number(item.total) || 0;
                return acc;
            },
            { active: 0, offline: 0, total: 0 }
        );

        // Prefer NAS utama (Dell/R630) agar main_interface tidak tertukar ether1 POP lain.
        const primaryOnline =
            routerStats.find(
                (r) =>
                    r.status === 'online' &&
                    r.main_interface &&
                    /dell|r630|skynet/i.test(String(r.name || ''))
            ) ||
            routerStats.find((r) => r.status === 'online' && r.main_interface);
        const resolvedMain = (primaryOnline && primaryOnline.main_interface) || preferredInterface;

        return res.json({
            success: true,
            mode: 'mikrotik',
            auth_mode: authMode,
            main_interface: resolvedMain,
            summary,
            routers: routerStats
            // olts sengaja tidak dikirim — menu OLT APK tetap kosong seperti versi sebelumnya
        });
    } catch (e) {
        logger.error('[mobile-adapter] network-status:', e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Gagal memuat status jaringan'
        });
    }
});

router.get('/network-status/routers/:routerId/pppoe-active', verifyToken, requireTechnician, async (req, res) => {
    const routerIdParam = String(req.params.routerId || '').trim();
    try {
        const { getMikrotikConnectionForRouter, getMikrotikConnection } = require('../../config/mikrotik');

        let routerRow = null;
        if (routerIdParam !== 'default') {
            const routerId = parseInt(routerIdParam, 10);
            if (!Number.isFinite(routerId) || routerId <= 0) {
                return res.status(400).json({ success: false, message: 'ID router tidak valid' });
            }
            const _rt = billingManager._tenantWhere('');
            routerRow = await new Promise((resolve, reject) => {
                db.get(
                    `SELECT * FROM routers WHERE id = ?${_rt.sql}`,
                    [routerId, ..._rt.params],
                    (err, row) => (err ? reject(err) : resolve(row || null))
                );
            });
            if (!routerRow) {
                return res.status(404).json({ success: false, message: 'Router tidak ditemukan' });
            }
        }

        const conn = await Promise.race([
            routerRow ? getMikrotikConnectionForRouter(routerRow) : getMikrotikConnection(),
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Koneksi router timeout')), 8000)
            ),
        ]);
        if (!conn) {
            return res.status(502).json({ success: false, message: 'Koneksi router gagal' });
        }

        const actives = await conn.write('/ppp/active/print', [
            '=.proplist=name,address,uptime,caller-id,service'
        ]);
        const sessions = (Array.isArray(actives) ? actives : [])
            .map((s) => ({
                name: s && s.name != null ? String(s.name).trim() : '',
                address: (s && s.address) || null,
                uptime: (s && s.uptime) || null,
                caller_id: (s && s['caller-id']) || null,
                service: (s && s.service) || null
            }))
            .filter((s) => s.name);

        const _ct = billingManager._tenantWhere('');
        const customers = await new Promise((resolve) => {
            db.all(
                `SELECT id, name, phone, pppoe_username, username FROM customers
                 WHERE (COALESCE(pppoe_username, '') != '' OR COALESCE(username, '') != '')${_ct.sql}`,
                _ct.params,
                (err, rows) => {
                    if (err) {
                        logger.warn('[mobile-adapter] pppoe-active customers:', err.message || err);
                        return resolve([]);
                    }
                    resolve(Array.isArray(rows) ? rows : []);
                }
            );
        });
        const customerByLogin = new Map();
        for (const c of customers) {
            for (const login of [c.pppoe_username, c.username]) {
                const key = String(login || '').trim().toLowerCase();
                if (key && !customerByLogin.has(key)) customerByLogin.set(key, c);
            }
        }

        const data = sessions
            .map((s) => {
                const c = customerByLogin.get(s.name.toLowerCase()) || null;
                return {
                    ...s,
                    customer_id: c ? c.id : null,
                    customer_name: c ? c.name : null,
                    customer_phone: c ? c.phone : null
                };
            })
            .sort((a, b) => a.name.localeCompare(b.name, 'id', { sensitivity: 'base' }));

        return res.json({
            success: true,
            router: {
                id: routerRow ? routerRow.id : 'default',
                name: routerRow
                    ? (routerRow.name || routerRow.nas_identifier || routerRow.nas_ip || `Router ${routerRow.id}`)
                    : 'Mikrotik Default'
            },
            total: data.length,
            data
        });
    } catch (e) {
        logger.warn('[mobile-adapter] pppoe-active router failed:', e.message || e);
        return res.status(500).json({
            success: false,
            message: e.message || 'Gagal memuat PPPoE aktif'
        });
    }
});

router.get('/odps/:odpId', verifyToken, requireTechnician, (req, res) => {
    const odpId = req.params.odpId;
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    db.get(
        `SELECT o.*,
                COUNT(CASE WHEN cr.customer_id IS NOT NULL THEN cr.id END) AS connected_customers
         FROM odps o
         LEFT JOIN cable_routes cr ON o.id = cr.odp_id
         WHERE (o.id = ? OR o.code = ?) AND o.tenant_id = ?
         GROUP BY o.id`,
        [odpId, odpId, tenantId],
        (err, odp) => {
            if (err || !odp) {
                return res.status(err ? 500 : 404).json({
                    success: false,
                    message: err ? err.message : 'ODP tidak ditemukan'
                });
            }
            db.all(
                `SELECT cr.*, c.name AS customer_name, c.phone AS customer_phone, c.id AS customer_id
                 FROM cable_routes cr
                 JOIN customers c ON cr.customer_id = c.id
                 WHERE cr.odp_id = ?
                   AND c.tenant_id = ?
                 ORDER BY cr.port_number, c.name`,
                [odp.id, tenantId],
                (e2, routes) => {
                    if (e2) {
                        return res.status(500).json({ success: false, message: e2.message });
                    }
                    const customers = (routes || []).map((cr) => ({
                        id: cr.customer_id,
                        name: cr.customer_name,
                        phone: cr.customer_phone,
                        port_number: cr.port_number,
                        status: cr.status
                    }));
                    res.json({
                        success: true,
                        data: {
                            odp,
                            customers
                        }
                    });
                }
            );
        }
    );
});

router.put('/odps/:odpId/capacity', verifyToken, requireTechnician, (req, res) => {
    const odpParam = String(req.params.odpId || '').trim();
    const cap = parseInt((req.body || {}).capacity, 10);
    if (!Number.isFinite(cap) || cap < 1) {
        return res.status(400).json({ success: false, message: 'Kapasitas tidak valid' });
    }
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    db.get(
        'SELECT id FROM odps WHERE (id = ? OR code = ? OR name = ?) AND tenant_id = ? LIMIT 1',
        [odpParam, odpParam, odpParam, tenantId],
        (err, row) => {
            if (err) {
                return res.status(500).json({ success: false, message: err.message });
            }
            if (!row) {
                return res.status(404).json({ success: false, message: 'ODP tidak ditemukan' });
            }
            db.run(
                "UPDATE odps SET capacity = ?, updated_at = datetime('now','localtime') WHERE id = ? AND tenant_id = ?",
                [cap, row.id, tenantId],
                function (e2) {
                    if (e2) {
                        return res.status(500).json({ success: false, message: e2.message });
                    }
                    if (this.changes === 0) {
                        return res.status(404).json({ success: false, message: 'ODP tidak ditemukan' });
                    }
                    res.json({ success: true, message: 'Kapasitas diperbarui' });
                }
            );
        }
    );
});

router.put('/odps/:code/location', verifyToken, requireTechnician, (req, res) => {
    const code = req.params.code;
    const { latitude, longitude, capacity, notes } = req.body || {};
    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return res.status(400).json({ success: false, message: 'Koordinat tidak valid' });
    }
    const cap = capacity != null ? parseInt(capacity, 10) : null;
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }

    db.get('SELECT id FROM odps WHERE code = ? AND tenant_id = ?', [code, tenantId], (err, row) => {
        if (err) {
            return res.status(500).json({ success: false, message: err.message });
        }
        if (row) {
            const sets = ['latitude = ?', 'longitude = ?', "updated_at = datetime('now','localtime')"];
            const vals = [lat, lng];
            if (Number.isFinite(cap) && cap > 0) {
                sets.push('capacity = ?');
                vals.push(cap);
            }
            if (notes != null) {
                sets.push('notes = ?');
                vals.push(String(notes));
            }
            vals.push(row.id, tenantId);
            db.run(`UPDATE odps SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`, vals, function (e2) {
                if (e2) {
                    return res.status(500).json({ success: false, message: e2.message });
                }
                return res.json({ success: true, message: 'Lokasi ODP diperbarui' });
            });
            return;
        }
        db.run(
            `INSERT INTO odps (name, code, latitude, longitude, capacity, status, notes, tenant_id)
             VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
            [
                code,
                code,
                lat,
                lng,
                Number.isFinite(cap) && cap > 0 ? cap : 8,
                notes != null ? String(notes) : '',
                tenantId
            ],
            function (e3) {
                if (e3) {
                    return res.status(500).json({ success: false, message: e3.message });
                }
                res.json({ success: true, message: 'ODP baru dibuat dengan lokasi' });
            }
        );
    });
});

function pickCustomerLookupRaw(body) {
    const b = body || {};
    const v = b.customer_db_id ?? b.customerDbId ?? b.customer_id ?? b.id;
    if (v === undefined || v === null) return '';
    if (typeof v === 'string' && v.trim() === '') return '';
    return v;
}

router.post('/odps/:odpId/assign', verifyToken, requireTechnician, (req, res) => {
    const odpParam = String(req.params.odpId || '').trim();
    const body = req.body || {};
    const { port_number, cable_length, cable_type, notes } = body;
    const port = parseInt(port_number, 10);
    const rawCustomer = pickCustomerLookupRaw(body);
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }

    if (!odpParam) {
        return res.status(400).json({ success: false, message: 'ODP tidak valid' });
    }
    if (!Number.isFinite(port) || port < 1) {
        return res.status(400).json({ success: false, message: 'Nomor port tidak valid' });
    }
    if (rawCustomer === undefined || rawCustomer === null || String(rawCustomer).trim() === '') {
        return res.status(400).json({ success: false, message: 'Pelanggan wajib dipilih' });
    }

    db.get(
        `SELECT id, latitude, longitude FROM odps WHERE (id = ? OR code = ? OR name = ?) AND tenant_id = ? LIMIT 1`,
        [odpParam, odpParam, odpParam, tenantId],
        (errOdp, odpRow) => {
            if (errOdp) {
                return res.status(500).json({ success: false, message: errOdp.message });
            }
            if (!odpRow) {
                return res.status(404).json({ success: false, message: 'ODP tidak ditemukan' });
            }
            const odpIntId = odpRow.id;

            const resolveCustomerPk = (cb) => {
                let s = String(rawCustomer).trim();
                const dotZero = /^(-?\d+)\.0+$/.exec(s);
                if (dotZero) s = dotZero[1];

                const tryByPrimaryKey = (cb2) => {
                    let idInt = null;
                    if (typeof rawCustomer === 'number' && Number.isFinite(rawCustomer) && Math.floor(rawCustomer) === rawCustomer) {
                        idInt = Math.floor(rawCustomer);
                    } else if (/^-?\d+$/.test(s)) {
                        idInt = parseInt(s, 10);
                    }
                    if (idInt == null || !Number.isFinite(idInt) || idInt < 1) {
                        return process.nextTick(() => cb2(null, null));
                    }
                    db.get(
                        'SELECT id FROM customers WHERE id = ? AND tenant_id = ?',
                        [idInt, tenantId],
                        (e0, rowById) => {
                            if (e0) return cb2(e0);
                            return cb2(null, rowById);
                        }
                    );
                };

                tryByPrimaryKey((e0, rowById) => {
                    if (e0) return cb(e0);
                    if (rowById) return cb(null, rowById);
                    db.get(
                        `SELECT id FROM customers
                         WHERE tenant_id = ?
                           AND (
                                LOWER(TRIM(COALESCE(CAST(customer_id AS TEXT), ''))) = LOWER(TRIM(?))
                             OR CAST(id AS TEXT) = ?
                             OR phone = ?
                             OR REPLACE(REPLACE(phone, ' ', ''), '-', '') = REPLACE(REPLACE(?, ' ', ''), '-', '')
                             OR username = ?
                             OR pppoe_username = ?
                           )
                         LIMIT 1`,
                        [tenantId, s, s, s, s, s, s],
                        cb
                    );
                });
            };

            const resolveCustomerInScope = (cb) => {
                resolveCustomerPk((e, row) => {
                    if (e || !row || !isAreaManagerReq(req)) return cb(e, row, true);
                    assertMobileAreaManagerCustomer(req, row.id)
                        .then((ok) => cb(null, row, ok))
                        .catch((err) => cb(err));
                });
            };

            resolveCustomerInScope((errC, custRow, inScope) => {
                if (errC) {
                    return res.status(500).json({ success: false, message: errC.message });
                }
                if (!custRow) {
                    return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
                }
                if (!inScope) {
                    return res.status(403).json({ success: false, message: 'Pelanggan di luar wilayah Anda' });
                }
                const custIntId = custRow.id;

                db.get(
                    `SELECT cr.id FROM cable_routes cr
                     JOIN customers c ON c.id = cr.customer_id
                     WHERE cr.customer_id = ? AND c.tenant_id = ?`,
                    [custIntId, tenantId],
                    (err, existing) => {
                    if (err) {
                        return res.status(500).json({ success: false, message: err.message });
                    }
                    if (existing) {
                        return res.status(400).json({ success: false, message: 'Pelanggan sudah punya jalur kabel' });
                    }

                    const notesVal = notes != null ? String(notes) : '';
                    const typeVal = (cable_type && String(cable_type).trim()) || 'Fiber Optic';

                    const runInsert = (lengthMeters) => {
                        db.run(
                            `INSERT INTO cable_routes (customer_id, odp_id, cable_length, cable_type, port_number, status, notes)
                             VALUES (?, ?, ?, ?, ?, 'connected', ?)`,
                            [custIntId, odpIntId, lengthMeters, typeVal, port, notesVal],
                            function (e2) {
                                if (e2) {
                                    return res.status(500).json({ success: false, message: e2.message });
                                }
                                db.run(
                                    `UPDATE odps SET used_ports = (
                                        SELECT COUNT(*) FROM cable_routes WHERE odp_id = ? AND status = "connected"
                                     ), updated_at = datetime('now','localtime')
                                     WHERE id = ? AND tenant_id = ?`,
                                    [odpIntId, odpIntId, tenantId],
                                    () => res.json({ success: true, message: 'Jalur kabel / port berhasil dipasangkan' })
                                );
                            }
                        );
                    };

                    if (cable_length != null && String(cable_length).trim() !== '') {
                        const len = parseFloat(cable_length);
                        return runInsert(Number.isFinite(len) ? len : 0);
                    }

                    db.get(
                        'SELECT latitude, longitude FROM customers WHERE id = ? AND tenant_id = ?',
                        [custIntId, tenantId],
                        (e3, customer) => {
                            if (e3) {
                                return res.status(500).json({ success: false, message: e3.message });
                            }
                            let len = 0;
                            if (
                                customer &&
                                odpRow &&
                                customer.latitude != null &&
                                customer.longitude != null &&
                                odpRow.latitude != null &&
                                odpRow.longitude != null
                            ) {
                                len = CableNetworkUtils.calculateCableDistance(
                                    { latitude: customer.latitude, longitude: customer.longitude },
                                    { latitude: odpRow.latitude, longitude: odpRow.longitude }
                                );
                            }
                            runInsert(len);
                        }
                    );
                });
            });
        }
    );
});

// --- Kolektor (Field Collector app) — notifikasi in-app ---
// NEW_INVOICE untuk pelanggan Isolir/Nonaktif disembunyikan (tidak untuk ditagih).
const COLLECTOR_NOTIF_TAGIH_VISIBLE = `
    NOT (
      UPPER(COALESCE(n.kind, '')) = 'NEW_INVOICE'
      AND EXISTS (
        SELECT 1
        FROM invoices i
        JOIN customers c ON c.id = i.customer_id
        WHERE n.ref_id = ('INV-' || CAST(i.id AS TEXT))
          AND (
            LOWER(TRIM(COALESCE(c.status, ''))) IN (
              'suspended', 'suspend', 'isolir', 'isolated', 'inactive', 'nonaktif'
            )
            OR LOWER(TRIM(COALESCE(c.status, ''))) LIKE '%isolir%'
          )
      )
    )
`;

router.get('/collector/notifications', verifyToken, requireCollector, (req, res) => {
    if (String(process.env.SKIP_MOBILE_NOTIFICATIONS || '').trim() === '1') {
        return res.json({ success: true, paused: true, data: { items: [], unread_count: 0 } });
    }
    const collectorId = parseCollectorId(req);
    if (!Number.isFinite(collectorId)) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const limit = Math.min(40, Math.max(1, parseInt(req.query.limit, 10) || 30));
    const cacheKey = `col:${collectorId}:${limit}`;
    const cached = getNotifCache(cacheKey);
    if (cached) return res.json(cached);
    db.get(
        `SELECT COUNT(*) AS c
         FROM collector_field_notifications n
         WHERE n.collector_id = ? AND n.read_at IS NULL
           AND (${COLLECTOR_NOTIF_TAGIH_VISIBLE})`,
        [collectorId],
        (e1, countRow) => {
            if (e1) {
                logger.error('[mobile-adapter] collector/notifications count:', e1);
                return res.status(500).json({ success: false, message: e1.message });
            }
            const unread_count = countRow ? countRow.c : 0;
            db.all(
                `SELECT n.id, n.collector_id, n.kind, n.ref_id, n.title, n.body, n.read_at, n.created_at
                 FROM collector_field_notifications n
                 WHERE n.collector_id = ?
                   AND (${COLLECTOR_NOTIF_TAGIH_VISIBLE})
                 ORDER BY datetime(n.created_at) DESC
                 LIMIT ?`,
                [collectorId, limit],
                (e2, rows) => {
                    if (e2) {
                        logger.error('[mobile-adapter] collector/notifications list:', e2);
                        return res.status(500).json({ success: false, message: e2.message });
                    }
                    const items = (rows || []).map((r) => ({
                        id: r.id,
                        kind: r.kind,
                        ref_id: r.ref_id,
                        title: r.title,
                        body: r.body,
                        read_at: r.read_at,
                        created_at: r.created_at,
                        unread: !r.read_at
                    }));
                    const payload = { success: true, data: { items, unread_count } };
                    setNotifCache(cacheKey, payload);
                    res.json(payload);
                }
            );
        }
    );
});

router.post('/collector/notifications/:notifId/read', verifyToken, requireCollector, (req, res) => {
    const collectorId = parseCollectorId(req);
    const nid = parseInt(req.params.notifId, 10);
    if (!Number.isFinite(collectorId) || !Number.isFinite(nid)) {
        return res.status(400).json({ success: false, message: 'Data tidak valid' });
    }
    db.run(
        `UPDATE collector_field_notifications SET read_at = datetime('now','localtime')
         WHERE id = ? AND collector_id = ?`,
        [nid, collectorId],
        function (err) {
            if (err) {
                return res.status(500).json({ success: false, message: err.message });
            }
            if (this.changes === 0) {
                return res.status(404).json({ success: false, message: 'Notifikasi tidak ditemukan' });
            }
            res.json({ success: true, message: 'Ditandai dibaca' });
        }
    );
});

router.post('/collector/notifications/read-all', verifyToken, requireCollector, (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!Number.isFinite(collectorId)) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    db.run(
        `UPDATE collector_field_notifications SET read_at = datetime('now','localtime')
         WHERE collector_id = ? AND read_at IS NULL`,
        [collectorId],
        function (err) {
            if (err) {
                return res.status(500).json({ success: false, message: err.message });
            }
            res.json({ success: true, message: 'Semua ditandai dibaca', updated: this.changes });
        }
    );
});

router.get('/collector/overview', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const { month, year } = parseCollectorPeriodQuery(req);
    try {
        const overviewTenantId = resolveReqTenantId(req);
        const isolirLedger = require('../../config/collectorIsolirLedger');
        const [collector, dashboardStats, allMappedCustomers, areaRows] = await Promise.all([
            billingManager.getCollectorById(collectorId),
            billingManager.getCollectorDashboardStats(collectorId, month, year),
            billingManager.getCollectorCustomers(collectorId, month, year, { skipRadius: true }),
            new Promise((resolve, reject) => {
                if (overviewTenantId == null) {
                    return resolve([]);
                }
                db.all(
                    'SELECT DISTINCT COALESCE(area, area_name) AS area FROM collector_areas WHERE collector_id = ? AND tenant_id = ? AND COALESCE(area, area_name) IS NOT NULL AND COALESCE(area, area_name) != "" LIMIT 8',
                    [collectorId, overviewTenantId],
                    (err, rows) => {
                        if (err) reject(err);
                        else resolve(rows || []);
                    }
                );
            })
        ]);
        let list = allMappedCustomers || [];
        if (overviewTenantId != null) {
            await isolirLedger.prepareForCollectorView(
                billingManager,
                overviewTenantId,
                list.map((c) => c.id)
            );
            // Setelah rollover, status bisa berubah — refresh pool ringan dari cache hasil sync.
            list = await billingManager.getCollectorCustomers(collectorId, month, year, {
                skipRadius: true
            });
        }
        const isolirIds =
            overviewTenantId != null
                ? await isolirLedger.getIsolirCustomerIdSet(
                      billingManager,
                      overviewTenantId,
                      year,
                      month
                  )
                : new Set();
        const nonaktifIds =
            overviewTenantId != null
                ? await isolirLedger.getNonaktifCustomerIdSet(
                      billingManager,
                      overviewTenantId,
                      year,
                      list,
                      month
                  )
                : new Set(
                      list
                          .filter((c) => collectorCustomerIsInactive(c))
                          .map((c) => Number(c.id))
                  );
        const poolIdSet = new Set(list.map((c) => Number(c.id)));
        const baruCount = list.filter((c) => matchesCollectorPelangganBaru(c)).length;
        const aktifCount = list.filter((c) => matchesCollectorPelangganAktif(c)).length;
        const nonaktifCount = [...nonaktifIds].filter((id) => poolIdSet.has(id)).length;
        // Total = aktif + nonaktif + baru
        const totalPelangganAktif = aktifCount + nonaktifCount + baruCount;
        const belumBayarCount = list.filter((c) => matchesAdminBelumLunasFromPaymentStatus(c)).length;
        const lunasCount = list.filter((c) => matchesAdminLunasFromPaymentStatus(c)).length;
        // Isolir menu = yang masih isolir di periode ini; yang sudah lunas/aktif atau Nonaktif tidak dihitung.
        const isolirCount = list.filter((c) =>
            matchesCollectorIsolirTab(c, isolirIds, nonaktifIds)
        ).length;
        const priorityCustomers = list
            .filter((c) => matchesAdminBelumLunasFromPaymentStatus(c) && !collectorCustomerIsIsolir(c))
            .slice(0, 5)
            .map((c) => ({
                id: c.id,
                name: c.name,
                address: c.address || '-',
                amount: Math.round(parseFloat(c.package_price || 0)),
                payment_status: c.payment_status,
                lifetime_payment_status: c.lifetime_payment_status || c.payment_status,
                status: c.status
            }));

        const targetMonth = Math.round(parseFloat(dashboardStats.tagihan?.total || 0));
        const terkumpul = Math.round(
            parseFloat((dashboardStats.tagihanLunas?.total ?? dashboardStats.lunas?.total) || 0)
        );
        const progressPct = targetMonth > 0 ? Math.min(100, Math.round((terkumpul / targetMonth) * 100)) : 0;
        const sisaTarget = Math.max(0, targetMonth - terkumpul);

        const areaLabel =
            areaRows.map((r) => r.area).filter(Boolean).join(', ') ||
            collector?.address ||
            'Wilayah penugasan';

        res.json({
            success: true,
            data: {
                collector: sanitizeCollectorRow(collector),
                statistics: sanitizeCollectorDashboardStats(dashboardStats),
                fieldUi: {
                    totalPelangganAktif,
                    aktifCount,
                    baruCount,
                    belumBayarCount,
                    lunasCount,
                    isolirCount,
                    nonaktifCount,
                    priorityCustomers,
                    targetMonth,
                    terkumpul,
                    progressPct,
                    sisaTarget,
                    areaLabel,
                    displayDate: new Date().toLocaleDateString('id-ID', {
                        weekday: 'long',
                        day: 'numeric',
                        month: 'long',
                        year: 'numeric'
                    })
                }
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] collector/overview', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat' });
    }
});

router.get('/collector/areas', verifyToken, requireCollector, (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    db.all(
        `SELECT DISTINCT COALESCE(area, area_name) AS area FROM collector_areas
         WHERE collector_id = ? AND tenant_id = ?
           AND COALESCE(area, area_name) IS NOT NULL AND TRIM(COALESCE(area, area_name)) != ''
         ORDER BY area ASC`,
        [collectorId, tenantId],
        (err, rows) => {
            if (err) {
                logger.error('[mobile-adapter] collector/areas', err);
                return res.status(500).json({ success: false, message: err.message });
            }
            const data = (rows || []).map((r) => ({ area: String(r.area).trim() }));
            res.json({ success: true, data });
        }
    );
});

router.get('/collector/customers', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const statusFilter = (req.query.status || '').toString().toLowerCase();
    const q = (req.query.q || '').toString();
    const areaFilter = (req.query.area || '').toString();
    const locationStatus = (req.query.location_status || '').toString().toLowerCase();
    const { month, year } = parseCollectorPeriodQuery(req);
    try {
        const customersTenantId = resolveReqTenantId(req);
        const isolirLedger = require('../../config/collectorIsolirLedger');
        if (
            customersTenantId != null &&
            !isolirLedger.isPrepareForCollectorViewFresh(customersTenantId)
        ) {
            const seedCustomers = await billingManager.getCollectorCustomers(
                collectorId,
                month,
                year,
                { skipRadius: true }
            );
            await isolirLedger.prepareForCollectorView(
                billingManager,
                customersTenantId,
                (seedCustomers || []).map((c) => c.id)
            );
        }
        const allMappedCustomers = await billingManager.getCollectorCustomers(
            collectorId,
            month,
            year
        );
        const isolirIds =
            customersTenantId != null
                ? await isolirLedger.getIsolirCustomerIdSet(
                      billingManager,
                      customersTenantId,
                      year,
                      month
                  )
                : null;
        const nonaktifIds =
            customersTenantId != null
                ? await isolirLedger.getNonaktifCustomerIdSet(
                      billingManager,
                      customersTenantId,
                      year,
                      allMappedCustomers || [],
                      month
                  )
                : null;
        let rows = filterCollectorCustomersForMobile(
            allMappedCustomers,
            statusFilter,
            q,
            areaFilter,
            { isolirIds, nonaktifIds }
        );
        if (locationStatus === 'tagged') {
            rows = rows.filter((c) => customerRowHasLocationTag(c));
        } else if (locationStatus === 'untagged') {
            rows = rows.filter((c) => !customerRowHasLocationTag(c));
        }
        const data = rows.map((c) => ({
            id: c.id,
            customer_id: c.customer_id != null && c.customer_id !== '' ? String(c.customer_id) : null,
            username: c.username != null ? String(c.username) : '',
            name: c.name,
            address: c.address || '',
            area: resolveCustomerAreaLabel(c),
            area_id:
                c.area_id != null && c.area_id !== '' && !Number.isNaN(Number(c.area_id))
                    ? Number(c.area_id)
                    : null,
            phone: c.phone || '',
            email: c.email || '',
            status: c.status,
            payment_status: c.payment_status,
            lifetime_payment_status: c.lifetime_payment_status || c.payment_status,
            package_price: Math.round(parseFloat(c.package_price || 0)),
            package_name: c.package_name || '',
            latitude:
                c.latitude != null && c.latitude !== '' && !Number.isNaN(parseFloat(c.latitude))
                    ? parseFloat(c.latitude)
                    : null,
            longitude:
                c.longitude != null && c.longitude !== '' && !Number.isNaN(parseFloat(c.longitude))
                    ? parseFloat(c.longitude)
                    : null,
            pppoe_username: c.pppoe_username != null ? String(c.pppoe_username) : '',
            pppoe_profile: c.pppoe_profile != null ? String(c.pppoe_profile) : '',
            router_name: c.router_name != null ? String(c.router_name) : ''
        }));
        attachAreaNamesFromMaster(data, (areaErr, enriched) => {
            if (areaErr) {
                logger.error('[mobile-adapter] collector/customers area', areaErr);
                return res.status(500).json({ success: false, message: areaErr.message || 'Gagal memuat' });
            }
            res.json({ success: true, data: enriched });
        }, resolveReqTenantId(req));
    } catch (error) {
        logger.error('[mobile-adapter] collector/customers', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat' });
    }
});

router.get('/collector/settlement', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const { month, year } = parseCollectorPeriodQuery(req);
    try {
        const [payments, dashboardStats] = await Promise.all([
            billingManager.getCollectorAllPayments(collectorId, month, year),
            billingManager.getCollectorDashboardStats(collectorId, month, year)
        ]);
        const s = dashboardStats.setoran || {};
        const sudahSetor = Math.round(parseFloat(s.sudah_setor || 0));
        const belumSetor = Math.round(parseFloat(s.belum_setor || 0));
        const totalHarusSetor = sudahSetor + belumSetor;
        const setoranProgressPct =
            totalHarusSetor > 0 ? Math.min(100, Math.round((sudahSetor / totalHarusSetor) * 100)) : 0;
        const paymentsSafe = (payments || []).slice(0, 100).map((p) => sanitizeCollectorPaymentRow(p));
        res.json({
            success: true,
            data: {
                setoranUi: { sudahSetor, belumSetor, totalHarusSetor, setoranProgressPct },
                payments: paymentsSafe
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] collector/settlement', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat' });
    }
});

router.get('/collector/me', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    try {
        const photoCol = await new Promise((resolve, reject) => {
            ensureCollectorsPhotoColumn((err, col) => (err ? reject(err) : resolve(col)));
        });
        const row = await new Promise((resolve, reject) => {
            db.get(
                `SELECT id, name, phone, email, address, commission_rate, status, created_at, ${photoCol} AS photo_path
                 FROM collectors WHERE id = ?`,
                [collectorId],
                (err, r) => (err ? reject(err) : resolve(r))
            );
        });
        if (!row) {
            return res.status(404).json({ success: false, message: 'Kolektor tidak ditemukan' });
        }
        const [dashboardStats, allPayments, monthlyCommission] = await Promise.all([
            billingManager.getCollectorDashboardStats(collectorId),
            billingManager.getCollectorAllPayments(collectorId),
            (async () => {
                const now = new Date();
                return billingManager.getCollectorMonthlyCommission(
                    collectorId,
                    now.getFullYear(),
                    now.getMonth() + 1
                );
            })()
        ]);
        const statsSafe = sanitizeCollectorDashboardStats(dashboardStats);
        const tagCount = parseInt(statsSafe.tagihan?.count || 0, 10) || 0;
        const paidDistinct = parseInt(statsSafe.lunas?.count || 0, 10) || 0;
        const successRate = tagCount > 0 ? Math.min(100, Math.round((paidDistinct / tagCount) * 100)) : 0;
        const totalCollections = (allPayments || []).filter((p) => p.status === 'completed').length;
        const photoRel = pickTechnicianPhotoPath(row);
        const payload = { ...row };
        delete payload.photo_path;
        if (photoRel) payload.photo_url = buildPhotoUrl(photoRel);
        res.json({
            success: true,
            data: {
                ...payload,
                profileStats: {
                    successRate,
                    totalCollections,
                    monthlyCommission: Math.round(parseFloat(monthlyCommission || 0))
                }
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] collector/me', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat' });
    }
});

router.post('/collector/me/photo', verifyToken, requireCollector, (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const body = req.body || {};
    const photoB64 = body.photo_base64 != null ? String(body.photo_base64).trim() : '';
    if (!photoB64) {
        return res.status(400).json({ success: false, message: 'Foto wajib diisi' });
    }

    let saved;
    try {
        saved = saveCollectorProfilePhotoFromBase64(photoB64);
    } catch (e) {
        return res.status(400).json({
            success: false,
            message: e && e.message ? e.message : 'Gagal memproses foto'
        });
    }

    ensureCollectorsPhotoColumn((colErr, photoCol) => {
        if (colErr) {
            logger.error('[mobile-adapter] collector/me/photo schema', colErr);
            return res.status(500).json({ success: false, message: colErr.message || 'Gagal skema' });
        }
        db.get(
            `SELECT id, ${photoCol} AS old_photo FROM collectors WHERE id = ?`,
            [collectorId],
            (getErr, colRow) => {
                if (getErr) {
                    logger.error('[mobile-adapter] collector/me/photo get', getErr);
                    return res.status(500).json({ success: false, message: getErr.message });
                }
                if (!colRow) {
                    return res.status(404).json({ success: false, message: 'Kolektor tidak ditemukan' });
                }
                db.run(
                    `UPDATE collectors SET ${photoCol} = ?, updated_at = datetime('now','localtime') WHERE id = ?`,
                    [saved.relPath, collectorId],
                    (upErr) => {
                        if (upErr) {
                            logger.error('[mobile-adapter] collector/me/photo update', upErr);
                            return res.status(500).json({ success: false, message: upErr.message });
                        }
                        if (colRow.old_photo && String(colRow.old_photo) !== saved.relPath) {
                            unlinkPhotoIfExists(String(colRow.old_photo));
                        }
                        res.json({
                            success: true,
                            message: 'Foto profil berhasil diperbarui',
                            data: { photo_url: buildPhotoUrl(saved.relPath) }
                        });
                    }
                );
            }
        );
    });
});

router.put('/collector/me', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const body = req.body || {};
    const name = body.name != null ? String(body.name).trim() : '';
    const phone = body.phone != null ? String(body.phone).trim() : '';
    const email = body.email != null ? String(body.email).trim() : '';
    const address = body.address != null ? String(body.address).trim() : '';
    if (!name) {
        return res.status(400).json({ success: false, message: 'Nama wajib diisi' });
    }
    if (!phone) {
        return res.status(400).json({ success: false, message: 'Nomor HP wajib diisi' });
    }
    try {
        await new Promise((resolve, reject) => {
            db.run(
                `UPDATE collectors
                 SET name = ?, phone = ?, email = ?, address = ?, updated_at = datetime('now','localtime')
                 WHERE id = ?`,
                [name, phone, email || null, address || null, collectorId],
                (err) => {
                    if (err) reject(err);
                    else resolve();
                }
            );
        });
        res.json({ success: true, message: 'Profil berhasil diperbarui' });
    } catch (error) {
        const msg = error && error.message ? String(error.message) : '';
        if (msg.includes('UNIQUE') && msg.toLowerCase().includes('phone')) {
            return res.status(400).json({ success: false, message: 'Nomor HP sudah dipakai kolektor lain' });
        }
        logger.error('[mobile-adapter] collector/me PUT', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal menyimpan' });
    }
});

async function collectorMappedCustomerIds(collectorId) {
    const list = await billingManager.getCollectorCustomers(collectorId);
    return new Set((list || []).map((c) => Number(c.id)));
}

/** Preview bayar di muka N bulan (tanpa membuat invoice). */
router.get('/collector/customer-prepaid-preview/:customerId', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    const months = Math.min(12, Math.max(1, parseInt(String(req.query.months || '1'), 10) || 1));
    const qStartYear = parseInt(String(req.query.start_year || ''), 10);
    const qStartMonth = parseInt(String(req.query.start_month || ''), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }
        const customer = await billingManager.getCustomerById(customerId);
        if (!customer) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }
        const st = String(customer.status || '')
            .toLowerCase()
            .trim();
        if (st === 'inactive' || st === 'nonaktif') {
            return res.status(400).json({
                success: false,
                message: 'Pelanggan nonaktif tidak bisa ditagih / bayar di muka'
            });
        }
        const packageData = customer.package_id
            ? await billingManager.getPackageById(customer.package_id)
            : null;
        if (!packageData || !billingManager.isBillablePackage(packageData)) {
            return res.status(400).json({ success: false, message: 'Paket tidak bisa ditagih' });
        }
        const { shiftPeriod } = require('../../config/collectorIsolirLedger');
        const now = new Date();
        const baseYear = Number.isFinite(qStartYear) ? qStartYear : now.getFullYear();
        const baseMonth =
            Number.isFinite(qStartMonth) && qStartMonth >= 1 && qStartMonth <= 12
                ? qStartMonth
                : now.getMonth() + 1;
        const basePrice = Number(packageData.price) || 0;
        const taxRate = billingManager.resolvePackageTaxRate(packageData);
        const amountWithTax = Math.round(billingManager.calculatePriceWithTax(basePrice, taxRate));
        const monthNames = [
            'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
            'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
        ];
        const periods = [];
        let payableTotal = 0;
        const payableInvoiceIds = [];
        for (let i = 0; i < months; i++) {
            const period = i === 0 ? { year: baseYear, month: baseMonth } : shiftPeriod(baseYear, baseMonth, i);
            const existing = await billingManager.getMonthlyInvoiceForCustomerMonth(
                customerId,
                period.year,
                period.month
            );
            const label = `${monthNames[period.month - 1]} ${period.year}`;
            if (existing) {
                const est = String(existing.status || '')
                    .toLowerCase()
                    .trim();
                const amount = Math.round(parseFloat(existing.amount) || amountWithTax);
                periods.push({
                    year: period.year,
                    month: period.month,
                    label,
                    status: est,
                    invoice_id: existing.id,
                    amount,
                    will_create: false,
                    will_charge: est === 'unpaid' || est === 'overdue'
                });
                if (est === 'unpaid' || est === 'overdue') {
                    payableTotal += amount;
                    payableInvoiceIds.push(existing.id);
                }
            } else {
                periods.push({
                    year: period.year,
                    month: period.month,
                    label,
                    status: 'new',
                    invoice_id: null,
                    amount: amountWithTax,
                    will_create: true,
                    will_charge: true
                });
                payableTotal += amountWithTax;
            }
        }
        res.json({
            success: true,
            data: {
                months,
                amount_per_month: amountWithTax,
                payable_total: payableTotal,
                payable_invoice_ids: payableInvoiceIds,
                periods
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] collector/customer-prepaid-preview', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal preview' });
    }
});

router.get('/collector/customer-invoices/:customerId', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }
        const cust = await billingManager.getCustomerById(customerId);
        const st = String((cust && cust.status) || '')
            .toLowerCase()
            .trim();
        // Nonaktif: tidak ada tagihan sama sekali di app kolektor.
        if (st === 'inactive' || st === 'nonaktif') {
            return res.json({ success: true, data: [] });
        }
        const invoices = await new Promise((resolve, reject) => {
            db.all(
                `SELECT i.*, p.name as package_name
                 FROM invoices i
                 LEFT JOIN packages p ON i.package_id = p.id
                 WHERE i.customer_id = ? AND i.status = 'unpaid' AND CAST(i.amount AS REAL) > 0
                 ORDER BY i.created_at DESC`,
                [customerId],
                (err, rows) => (err ? reject(err) : resolve(rows || []))
            );
        });
        res.json({ success: true, data: invoices });
    } catch (error) {
        logger.error('[mobile-adapter] collector/customer-invoices', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat' });
    }
});

/** Kalender dari bulan ini s/d akhir 2027: status lunas/belum + detail invoice per bulan. */
router.get('/collector/customer-billing-calendar/:customerId', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    const endYear = parseInt(String(req.query.end_year || 2027), 10) || 2027;
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }
        const cust = await billingManager.getCustomerById(customerId);
        const st = String((cust && cust.status) || '')
            .toLowerCase()
            .trim();
        if (st === 'inactive' || st === 'nonaktif') {
            const now = new Date();
            return res.json({
                success: true,
                data: {
                    start_year: now.getFullYear(),
                    start_month: now.getMonth() + 1,
                    end_year: endYear,
                    year: now.getFullYear(),
                    amount_per_month: 0,
                    package_name: null,
                    months: [],
                    inactive: true
                }
            });
        }
        const data = await billingManager.getCollectorBillingCalendar(customerId, {
            endYear
        });
        res.json({ success: true, data });
    } catch (error) {
        logger.error('[mobile-adapter] collector/customer-billing-calendar', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat kalender' });
    }
});

/** Pastikan invoice bulan tertentu ada, lalu kolektor lanjut ke halaman bayar. */
router.post('/collector/customer-ensure-month-invoice/:customerId', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    const year = parseInt(String((req.body || {}).year || new Date().getFullYear()), 10);
    const month = parseInt(String((req.body || {}).month || 0), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    if (!Number.isFinite(month) || month < 1 || month > 12) {
        return res.status(400).json({ success: false, message: 'Bulan tidak valid' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }
        // Isolir/nonaktif tidak boleh dapat tagihan baru.
        const result = await billingManager.ensureSingleMonthInvoice(customerId, year, month);
        const inv = result.invoice || {};
        res.json({
            success: true,
            created: !!result.created,
            data: {
                id: inv.id,
                invoice_number: inv.invoice_number,
                amount: inv.amount,
                due_date: inv.due_date,
                status: inv.status,
                year,
                month
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] collector/customer-ensure-month-invoice', error);
        res.status(400).json({ success: false, message: error.message || 'Gagal menyiapkan tagihan' });
    }
});

/** Buat/ambil N invoice bulanan (tampilkan kode di layar bayar sebelum submit). */
router.post('/collector/customer-ensure-prepaid-invoices/:customerId', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    const months = Math.min(12, Math.max(1, parseInt(String((req.body || {}).months || 1), 10) || 1));
    const startYear = parseInt(String((req.body || {}).start_year || ''), 10);
    const startMonth = parseInt(String((req.body || {}).start_month || ''), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }
        // Isolir/nonaktif tidak boleh dapat tagihan baru.
        const opts = {};
        if (Number.isFinite(startYear)) opts.startYear = startYear;
        if (Number.isFinite(startMonth) && startMonth >= 1 && startMonth <= 12) {
            opts.startMonth = startMonth;
        }
        const result = await billingManager.ensurePrepaidMonthlyInvoices(customerId, months, opts);
        const invoiceIds = (result.invoiceIds || []).filter((id) => Number.isFinite(id) && id > 0);
        const invoices = [];
        for (const id of invoiceIds) {
            const inv = await billingManager.getInvoiceById(id);
            if (inv) {
                invoices.push({
                    id: inv.id,
                    invoice_number: inv.invoice_number,
                    amount: inv.amount,
                    due_date: inv.due_date,
                    created_at: inv.created_at,
                    status: inv.status,
                    package_name: inv.package_name || null
                });
            }
        }
        res.json({
            success: true,
            data: {
                invoice_ids: invoiceIds,
                created_ids: result.createdIds || [],
                periods: result.periods || [],
                amount_per_month: result.amount_per_month || 0,
                invoices
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] collector/customer-ensure-prepaid-invoices', error);
        res.status(400).json({ success: false, message: error.message || 'Gagal menyiapkan tagihan' });
    }
});

router.get('/collector/customer-invoice-history/:customerId', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }
        const cust = await billingManager.getCustomerById(customerId);
        const st = String((cust && cust.status) || '')
            .toLowerCase()
            .trim();
        if (st === 'inactive' || st === 'nonaktif') {
            return res.json({ success: true, data: [] });
        }
        const rows = await new Promise((resolve, reject) => {
            db.all(
                `SELECT i.*, p.name as package_name
                 FROM invoices i
                 LEFT JOIN packages p ON i.package_id = p.id
                 WHERE i.customer_id = ?
                   AND strftime('%Y', i.created_at) = strftime('%Y', 'now', 'localtime')
                   AND LOWER(TRIM(COALESCE(i.status, ''))) NOT IN ('cancelled', 'canceled')
                 ORDER BY i.created_at DESC
                 LIMIT 240`,
                [customerId],
                (err, r) => (err ? reject(err) : resolve(r || []))
            );
        });
        res.json({ success: true, data: rows });
    } catch (error) {
        logger.error('[mobile-adapter] collector/customer-invoice-history', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat' });
    }
});

router.get('/collector/customer-ppp-session/:customerId', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }
        const row = await new Promise((resolve, reject) => {
            db.get(
                'SELECT pppoe_username, username FROM customers WHERE id = ?',
                [customerId],
                (err, r) => (err ? reject(err) : resolve(r || null))
            );
        });
        if (!row) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }
        const login =
            (row.pppoe_username && String(row.pppoe_username).trim()) ||
            (row.username && String(row.username).trim()) ||
            '';
        const { getPppoeLoginOnlineStatus } = require('../../config/mikrotik');
        const { online, authMode } = await getPppoeLoginOnlineStatus(login);
        res.json({
            success: true,
            data: {
                online: Boolean(online),
                auth_mode: authMode || 'unknown',
                login_checked: login
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] collector/customer-ppp-session', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat' });
    }
});

router.get('/collector/customer-traffic/:customerId', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    const tenantId = resolveReqTenantId(req);
    if (tenantId == null) {
        return res.status(400).json({ success: false, message: 'Konteks tenant wajib' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }
        return await respondCustomerPppoeTraffic(res, customerId, tenantId);
    } catch (error) {
        logger.error('[mobile-adapter] collector/customer-traffic', error);
        return res.status(500).json({ success: false, message: error.message || 'Gagal memuat trafik' });
    }
});

router.post('/collector/customer-isolir/:customerId', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }
        const customer = await billingManager.getCustomerById(customerId);
        if (!customer) {
            return res.status(404).json({ success: false, message: 'Pelanggan tidak ditemukan' });
        }
        if (String(customer.status || '')
            .toLowerCase()
            .trim() === 'suspended') {
            return res.status(400).json({ success: false, message: 'Pelanggan sudah dalam status isolir' });
        }
        const rawReason = req.body && req.body.reason != null ? String(req.body.reason).trim() : '';
        const reason =
            rawReason.length > 0
                ? rawReason.slice(0, 400)
                : 'Isolir manual oleh kolektor (peringatan)';
        const serviceSuspension = require('../../config/serviceSuspension');
        // Urutan: RADIUS/Mikrotik (profil isolir + putus sesi) → WA → baru update status DB (tanpa GenieACS/email)
        const result = await serviceSuspension.suspendCustomerService(customer, reason, {
            skipBillingStatus: true,
            awaitWhatsApp: true
        });
        if (!result || !result.success) {
            const det = result && result.results ? JSON.stringify(result.results) : '';
            logger.warn(`[mobile-adapter] isolir: gagal jaringan/WA. ${det}`);
            return res.status(502).json({
                success: false,
                message: 'Gagal menyelesaikan isolir (Mikrotik/RADIUS). Coba lagi atau hubungi admin.',
                data: { customerId, details: result && result.results }
            });
        }
        const isolirTenantId = resolveReqTenantId(req);
        await billingManager.setCustomerStatusById(customerId, 'suspended', {
            skipRadiusSync: true,
            isolirBy: `collector:${collectorId}`,
            isolirReason: reason
        });
        if (isolirTenantId != null) {
            try {
                const isolirLedger = require('../../config/collectorIsolirLedger');
                await isolirLedger.recordIsolir(billingManager, customerId, isolirTenantId, {
                    by: `collector:${collectorId}`,
                    reason
                });
            } catch (ledgerErr) {
                logger.warn(
                    `[mobile-adapter] isolir ledger: ${ledgerErr && ledgerErr.message}`
                );
            }
        }
        return res.json({
            success: true,
            message: 'Pelanggan diisolir; notifikasi WA dikirim bila diaktifkan.',
            data: { customerId }
        });
    } catch (error) {
        logger.error('[mobile-adapter] collector/customer-isolir', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal isolir' });
    }
});

/** Normalisasi nomor HP pelanggan (format lokal 08…). */
function normalizeCustomerPhoneInput(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length < 9 || digits.length > 15) return null;
    if (digits.startsWith('0')) return digits;
    if (digits.startsWith('62')) return `0${digits.slice(2)}`;
    return `0${digits}`;
}

router.patch('/collector/customers/:customerId/phone', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    const phone = normalizeCustomerPhoneInput(req.body && req.body.phone);
    if (!phone) {
        return res.status(400).json({ success: false, message: 'Nomor HP tidak valid (min. 9 digit)' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }
        await new Promise((resolve, reject) => {
            db.run('UPDATE customers SET phone = ? WHERE id = ?', [phone, customerId], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
        res.json({ success: true, data: { phone }, message: 'Nomor HP diperbarui' });
    } catch (error) {
        logger.error('[mobile-adapter] collector/customers/phone', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal menyimpan nomor HP' });
    }
});

router.patch(
    '/collector/customers/:customerId/invoices/:invoiceId/due-date',
    verifyToken,
    requireCollector,
    async (req, res) => {
        const collectorId = parseCollectorId(req);
        if (!collectorId) {
            return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
        }
        const customerId = parseInt(String(req.params.customerId), 10);
        const invoiceId = parseInt(String(req.params.invoiceId), 10);
        if (!Number.isFinite(customerId) || customerId <= 0 || !Number.isFinite(invoiceId) || invoiceId <= 0) {
            return res.status(400).json({ success: false, message: 'ID tidak valid' });
        }
        const dueDate = String((req.body && req.body.due_date) || '').trim().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
            return res.status(400).json({ success: false, message: 'Format tanggal harus YYYY-MM-DD' });
        }
        try {
            const allowed = await collectorMappedCustomerIds(collectorId);
            if (!allowed.has(customerId)) {
                return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
            }
            const inv = await billingManager.getInvoiceById(invoiceId);
            if (!inv || Number(inv.customer_id) !== customerId) {
                return res.status(404).json({ success: false, message: 'Tagihan tidak ditemukan' });
            }
            if (String(inv.status || '').toLowerCase() === 'paid') {
                return res.status(400).json({ success: false, message: 'Tagihan sudah lunas, jatuh tempo tidak dapat diubah' });
            }
            await new Promise((resolve, reject) => {
                db.run(
                    'UPDATE invoices SET due_date = ? WHERE id = ? AND customer_id = ?',
                    [dueDate, invoiceId, customerId],
                    (err) => {
                        if (err) reject(err);
                        else resolve();
                    }
                );
            });
            const updated = await billingManager.getInvoiceById(invoiceId);
            res.json({
                success: true,
                data: { id: invoiceId, due_date: updated.due_date },
                message: 'Jatuh tempo diperbarui'
            });
        } catch (error) {
            logger.error('[mobile-adapter] collector/customers/.../due-date', error);
            res.status(500).json({ success: false, message: error.message || 'Gagal menyimpan jatuh tempo' });
        }
    }
);

router.post(
    '/collector/payment',
    verifyToken,
    requireCollector,
    collectorPaymentMulterSingle('payment_proof'),
    async (req, res) => {
        const collectorId = parseCollectorId(req);
        if (!collectorId) {
            return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
        }
        const {
            customer_id,
            payment_amount,
            payment_method,
            notes,
            invoice_ids,
            discount_amount,
            prepaid_months,
            bill_year,
            bill_month
        } = req.body || {};
        const customerIdNum = parseInt(String(customer_id), 10);
        if (!Number.isFinite(customerIdNum) || customerIdNum <= 0) {
            return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
        }
        const method = (payment_method || '').toString().trim().toLowerCase();
        const needsProof =
            method === 'transfer' ||
            method === 'transfer bank' ||
            method === 'transfer_bank' ||
            method.includes('transfer');
        if (needsProof && !req.file) {
            return res.status(400).json({ success: false, message: 'Foto bukti transfer wajib diunggah' });
        }
        try {
            const allowed = await collectorMappedCustomerIds(collectorId);
            if (!allowed.has(customerIdNum)) {
                return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
            }
            const paymentProof = req.file ? `/uploads/payments/${req.file.filename}` : null;
            const result = await submitCollectorPayment({
                collectorId,
                customer_id: customerIdNum,
                payment_amount,
                payment_method: method,
                notes,
                invoice_ids,
                discount_amount,
                prepaid_months,
                bill_year,
                bill_month,
                paymentProofRelativePath: paymentProof
            });
            if (!result.ok) {
                return res.status(result.status || 400).json({ success: false, message: result.message });
            }
            const savedMsg =
                result.message ||
                (needsProof
                    ? 'Pembayaran transfer tersimpan — masuk penerimaan kantor (bukan setoran tunai kolektor).'
                    : 'Pembayaran berhasil disimpan');
            res.json({
                success: true,
                message: savedMsg,
                payment_id: result.payment_id,
                payment_ids: Array.isArray(result.payment_ids) ? result.payment_ids : [],
                paid_invoice_ids: Array.isArray(result.paid_invoice_ids) ? result.paid_invoice_ids : [],
                commission_amount: result.commission_amount,
                already_recorded: !!result.already_recorded
            });
        } catch (error) {
            logger.error('[mobile-adapter] collector/payment', error);
            res.status(500).json({ success: false, message: error.message || 'Gagal menyimpan' });
        }
    }
);

async function collectorReceiptSettingsForMobile(tenantId) {
    let settings = {};
    const tid = parseInt(String(tenantId), 10);
    if (Number.isFinite(tid) && tid > 0) {
        const { getFullSettingsForTenantId } = require('../../config/platform/tenantSettingsManager');
        settings = await getFullSettingsForTenantId(tid);
    }
    const { DEFAULT_COMPANY_HEADER } = require('../../config/companyBranding');
    return {
        companyHeader: DEFAULT_COMPANY_HEADER,
        footerInfo: settings.footer_info || '',
        logoFilename: settings.logo_filename || 'logo.png',
        company_slogan: settings.company_slogan || '',
        company_website: settings.company_website || '',
        invoice_notes: '',
        payment_bank_name: '',
        payment_account_number: '',
        payment_account_holder: '',
        payment_cash_address: '',
        payment_cash_hours: '',
        contact_phone: settings.contact_phone || '',
        contact_email: settings.contact_email || '',
        contact_address: settings.contact_address || '',
        contact_whatsapp: settings.contact_whatsapp || ''
    };
}

function sanitizeInvoiceForCollectorReceipt(inv, paymentTotals) {
    if (!inv || typeof inv !== 'object') return null;
    const n = (v) => {
        const x = Number(v);
        return Number.isFinite(x) ? x : 0;
    };
    const s = (v) => (v == null ? '' : String(v));
    const invoiceAmount = n(inv.amount);
    const discount =
        paymentTotals && Number.isFinite(Number(paymentTotals.discount_amount))
            ? Math.max(0, n(paymentTotals.discount_amount))
            : 0;
    const amountPaid =
        paymentTotals && Number.isFinite(Number(paymentTotals.amount_paid))
            ? Math.max(0, n(paymentTotals.amount_paid))
            : Math.max(0, invoiceAmount - discount);
    const paymentDate =
        paymentTotals && paymentTotals.payment_date
            ? s(paymentTotals.payment_date)
            : inv.payment_date != null
              ? s(inv.payment_date)
              : '';
    const paymentMethod =
        paymentTotals && paymentTotals.payment_method
            ? s(paymentTotals.payment_method)
            : s(inv.payment_method);
    return {
        id: n(inv.id),
        invoice_number: s(inv.invoice_number),
        status: s(inv.status),
        amount: invoiceAmount,
        discount_amount: discount,
        amount_paid: amountPaid,
        base_amount: inv.base_amount != null && inv.base_amount !== '' ? n(inv.base_amount) : null,
        tax_rate: inv.tax_rate != null && inv.tax_rate !== '' ? n(inv.tax_rate) : null,
        created_at: s(inv.created_at),
        due_date: s(inv.due_date),
        payment_date: paymentDate,
        payment_method: paymentMethod,
        notes: s(inv.notes),
        package_name: s(inv.package_name),
        package_speed: s(inv.package_speed),
        customer_name: s(inv.customer_name),
        customer_username: s(inv.customer_username),
        customer_phone: s(inv.customer_phone),
        customer_address: s(inv.customer_address),
        tenant_id: n(inv.tenant_id)
    };
}

/** Resi / cetak invoice (setara /admin/billing/invoices/:id/print) untuk pelanggan di wilayah kolektor. */
async function resolveCollectorPaidReceiptInvoice(customerId, invoiceIdOptional) {
    let full = null;

    if (Number.isFinite(invoiceIdOptional) && invoiceIdOptional > 0) {
        const row = await billingManager.getInvoiceById(invoiceIdOptional);
        if (!row) {
            const err = new Error('Invoice tidak ditemukan');
            err.status = 404;
            throw err;
        }
        if (Number(row.customer_id) !== customerId) {
            const err = new Error('Invoice bukan milik pelanggan ini');
            err.status = 403;
            throw err;
        }
        if (String(row.status || '').toLowerCase() !== 'paid') {
            const err = new Error('Resi hanya untuk tagihan yang sudah lunas');
            err.status = 400;
            throw err;
        }
        full = row;
    } else {
        const list = await billingManager.getInvoicesByCustomer(customerId);
        const paid = (list || [])
            .filter((i) => String(i.status || '').toLowerCase() === 'paid')
            .sort((a, b) => {
                const ta = new Date(a.payment_date || a.updated_at || a.created_at || 0).getTime();
                const tb = new Date(b.payment_date || b.updated_at || b.created_at || 0).getTime();
                return tb - ta;
            });
        const pick = paid[0];
        if (!pick) {
            const err = new Error('Belum ada invoice lunas untuk ditampilkan sebagai resi');
            err.status = 404;
            throw err;
        }
        full = await billingManager.getInvoiceById(pick.id);
    }

    if (!full) {
        const err = new Error('Data invoice tidak tersedia');
        err.status = 404;
        throw err;
    }
    return full;
}

function parseReceiptInvoiceIdsQuery(query) {
    const raw = query && (query.invoice_ids != null ? query.invoice_ids : query.invoice_id);
    if (raw == null || raw === '') return [];
    if (Array.isArray(raw)) {
        return raw.map((v) => parseInt(String(v), 10)).filter((n) => Number.isFinite(n) && n > 0);
    }
    const s = String(raw).trim();
    if (!s) return [];
    if (s.startsWith('[')) {
        try {
            const arr = JSON.parse(s);
            if (Array.isArray(arr)) {
                return arr.map((v) => parseInt(String(v), 10)).filter((n) => Number.isFinite(n) && n > 0);
            }
        } catch (_) {
            /* fall through */
        }
    }
    return s
        .split(',')
        .map((v) => parseInt(String(v).trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0);
}

/**
 * Resolve satu atau banyak invoice lunas untuk resi kolektor.
 * Jika hanya satu ID diberikan, otomatis perluas ke sibling yang dibayar dalam sesi yang sama.
 */
async function resolveCollectorPaidReceiptInvoices(customerId, query) {
    const explicitIds = parseReceiptInvoiceIdsQuery(query || {});
    let ids = [...new Set(explicitIds)];

    if (ids.length === 0) {
        const latest = await resolveCollectorPaidReceiptInvoice(customerId, null);
        ids = await billingManager.findSiblingCollectorPaidInvoiceIds(customerId, latest.id);
    } else if (ids.length === 1) {
        // Pastikan valid dulu, lalu perluas batch
        await resolveCollectorPaidReceiptInvoice(customerId, ids[0]);
        ids = await billingManager.findSiblingCollectorPaidInvoiceIds(customerId, ids[0]);
    } else {
        for (const id of ids) {
            await resolveCollectorPaidReceiptInvoice(customerId, id);
        }
    }

    const invoices = [];
    for (const id of ids) {
        const full = await billingManager.getInvoiceById(id);
        if (!full) continue;
        if (Number(full.customer_id) !== customerId) continue;
        if (String(full.status || '').toLowerCase() !== 'paid') continue;
        const paymentTotals = await billingManager.getCollectorReceiptTotalsForInvoice(full.id);
        invoices.push(sanitizeInvoiceForCollectorReceipt(full, paymentTotals));
    }
    if (!invoices.length) {
        const err = new Error('Belum ada invoice lunas untuk ditampilkan sebagai resi');
        err.status = 404;
        throw err;
    }

    invoices.sort((a, b) => {
        const da = new Date(a.due_date || a.created_at || 0).getTime();
        const db = new Date(b.due_date || b.created_at || 0).getTime();
        return da - db;
    });

    const batchTotals = await billingManager.getCollectorReceiptTotalsForInvoices(
        invoices.map((i) => i.id)
    );
    return { invoices, batchTotals };
}

router.get('/collector/customers/:customerId/receipt', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }

        const { invoices, batchTotals } = await resolveCollectorPaidReceiptInvoices(customerId, req.query);
        const primary = invoices[0];
        const mergedPrimary =
            invoices.length === 1
                ? primary
                : {
                      ...primary,
                      discount_amount: batchTotals ? Number(batchTotals.discount_amount) || 0 : 0,
                      amount_paid: batchTotals ? Number(batchTotals.amount_paid) || 0 : primary.amount_paid,
                      payment_date: (batchTotals && batchTotals.payment_date) || primary.payment_date,
                      payment_method: (batchTotals && batchTotals.payment_method) || primary.payment_method
                  };

        res.json({
            success: true,
            data: {
                invoice: mergedPrimary,
                invoices,
                totals: {
                    invoice_count: invoices.length,
                    gross_amount: batchTotals ? Number(batchTotals.invoice_amount) || 0 : invoices.reduce((s, i) => s + (Number(i.amount) || 0), 0),
                    discount_amount: batchTotals ? Number(batchTotals.discount_amount) || 0 : 0,
                    amount_paid: batchTotals
                        ? Number(batchTotals.amount_paid) || 0
                        : invoices.reduce((s, i) => s + (Number(i.amount_paid) || 0), 0),
                    payment_method: (batchTotals && batchTotals.payment_method) || primary.payment_method || '',
                    payment_date: (batchTotals && batchTotals.payment_date) || primary.payment_date || ''
                },
                settings: await collectorReceiptSettingsForMobile(
                    resolveReqTenantId(req) || (primary && primary.tenant_id)
                )
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] collector/customers/.../receipt', error);
        res.status(error.status || 500).json({ success: false, message: error.message || 'Gagal memuat' });
    }
});

/** Unduh PDF invoice lunas — kolektor membagikannya lewat WhatsApp di HP. */
router.get('/collector/customers/:customerId/receipt/pdf', verifyToken, requireCollector, async (req, res) => {
    const collectorId = parseCollectorId(req);
    if (!collectorId) {
        return res.status(400).json({ success: false, message: 'ID kolektor tidak valid' });
    }
    const customerId = parseInt(String(req.params.customerId), 10);
    if (!Number.isFinite(customerId) || customerId <= 0) {
        return res.status(400).json({ success: false, message: 'ID pelanggan tidak valid' });
    }
    try {
        const allowed = await collectorMappedCustomerIds(collectorId);
        if (!allowed.has(customerId)) {
            return res.status(403).json({ success: false, message: 'Pelanggan tidak ada di wilayah Anda' });
        }

        const { invoices } = await resolveCollectorPaidReceiptInvoices(customerId, req.query);
        const { generateInvoicePdf, generateCollectorBatchReceiptPdf } = require('../../config/invoicePdf');
        let pdfResult;
        if (invoices.length > 1 && typeof generateCollectorBatchReceiptPdf === 'function') {
            pdfResult = await generateCollectorBatchReceiptPdf(invoices.map((i) => i.id));
        } else {
            pdfResult = await generateInvoicePdf(invoices[0].id);
        }
        if (!pdfResult || !pdfResult.buffer) {
            return res.status(500).json({ success: false, message: 'Gagal membuat PDF invoice' });
        }

        const fileName =
            pdfResult.fileName ||
            (invoices.length > 1
                ? `Resi-${invoices.length}-invoice.pdf`
                : `Invoice-${invoices[0].invoice_number || invoices[0].id}.pdf`);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/"/g, '')}"`);
        res.send(pdfResult.buffer);
    } catch (error) {
        logger.error('[mobile-adapter] collector/customers/.../receipt/pdf', error);
        res.status(error.status || 500).json({ success: false, message: error.message || 'Gagal membuat PDF' });
    }
});

function normalizeWarehouseScan(raw) {
    return String(raw ?? '')
        .trim()
        .replace(/^\uFEFF/, '');
}

function genWarehousePublicCode() {
    return `WH${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
}

function parseEmployeeScanForWarehouseMobile(raw) {
    const trimmed = normalizeWarehouseScan(raw);
    if (!trimmed) return null;
    const upper = trimmed.toUpperCase();
    if (upper.startsWith('EMP')) return { kind: 'code', value: upper };
    try {
        const j = JSON.parse(trimmed);
        if (j && j.type === 'employee') {
            if (j.id != null) return { kind: 'id', value: parseInt(j.id, 10) };
            if (j.public_code) return { kind: 'code', value: String(j.public_code).trim().toUpperCase() };
        }
    } catch (_) {
        // Bukan JSON, lanjut validasi sebagai kode biasa.
    }
    return null;
}

async function resolveWarehouseEmployee(reqBody) {
    const employeeIdRaw = reqBody.employee_id ?? reqBody.employeeId;
    if (employeeIdRaw != null && String(employeeIdRaw).trim() !== '') {
        const employeeId = parseInt(employeeIdRaw, 10);
        if (!Number.isInteger(employeeId)) {
            return { error: { status: 400, message: 'ID karyawan tidak valid.' } };
        }
        const row = await dbGetP(
            `SELECT id, nama_lengkap, nik, jabatan, public_code, status FROM employees WHERE id = ?`,
            [employeeId]
        );
        if (!row) return { error: { status: 404, message: 'Karyawan tidak ditemukan.' } };
        if (row.status !== 'aktif') return { error: { status: 400, message: 'Karyawan tidak aktif.' } };
        return { employee: row };
    }

    const parsed = parseEmployeeScanForWarehouseMobile(reqBody.employee_code ?? reqBody.employee_qr ?? reqBody.employeeQr ?? '');
    if (!parsed) return { employee: null };
    const row =
        parsed.kind === 'id'
            ? await dbGetP(
                  `SELECT id, nama_lengkap, nik, jabatan, public_code, status FROM employees WHERE id = ?`,
                  [parsed.value]
              )
            : await dbGetP(
                  `SELECT id, nama_lengkap, nik, jabatan, public_code, status FROM employees WHERE UPPER(TRIM(public_code)) = ?`,
                  [parsed.value]
              );
    if (!row) return { error: { status: 404, message: parsed.kind === 'id' ? 'Karyawan tidak ditemukan.' : 'Kode karyawan tidak dikenali.' } };
    if (row.status !== 'aktif') return { error: { status: 400, message: 'Karyawan tidak aktif.' } };
    return { employee: row };
}

router.get('/admin/warehouse/items', verifyToken, requireAdmin, async (req, res) => {
    try {
        const activeOnly = req.query.all !== '1';
        const rows = await dbAllP(
            activeOnly
                ? `SELECT * FROM warehouse_items WHERE is_active = 1${hasTenantContext() ? ' AND tenant_id = ?' : ''} ORDER BY name COLLATE NOCASE`
                : `SELECT * FROM warehouse_items${hasTenantContext() ? ' WHERE tenant_id = ?' : ''} ORDER BY is_active DESC, name COLLATE NOCASE`,
            hasTenantContext() ? [getTenantId()] : []
        );
        res.json({ success: true, items: rows });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/items:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat barang' });
    }
});

router.post('/admin/warehouse/items', verifyToken, requireAdmin, denyAreaManager, async (req, res) => {
    const name = String(req.body.name ?? '').trim();
    if (!name) return res.status(400).json({ success: false, message: 'Nama barang wajib diisi' });
    const unit = String(req.body.unit ?? '').trim();
    const low = Math.max(0, parseInt(req.body.low_stock_threshold, 10) || 5);
    try {
        const r = await dbRunP(
            `INSERT INTO warehouse_items (name, unit, low_stock_threshold, is_active, tenant_id) VALUES (?,?,?,1,?)`,
            [name, unit, low, hasTenantContext() ? getTenantId() : 1]
        );
        res.json({ success: true, id: r.lastID });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/items post:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal menyimpan barang' });
    }
});

router.put('/admin/warehouse/items/:id', verifyToken, requireAdmin, denyAreaManager, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const name = String(req.body.name ?? '').trim();
    if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'ID tidak valid' });
    if (!name) return res.status(400).json({ success: false, message: 'Nama barang wajib diisi' });
    const unit = String(req.body.unit ?? '').trim();
    const low = Math.max(0, parseInt(req.body.low_stock_threshold, 10) || 0);
    const isActive = req.body.is_active === false || req.body.is_active === 0 ? 0 : 1;
    try {
        await dbRunP(
            `UPDATE warehouse_items SET name = ?, unit = ?, low_stock_threshold = ?, is_active = ?, updated_at = ? WHERE id = ?`,
            [name, unit, low, isActive, getLocalTimestamp(), id]
        );
        res.json({ success: true });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/items put:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal mengubah barang' });
    }
});

router.delete('/admin/warehouse/items/:id', verifyToken, requireAdmin, denyAreaManager, async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ success: false, message: 'ID tidak valid' });
    try {
        const used = await dbGetP(`SELECT COUNT(*) AS c FROM warehouse_units WHERE item_id = ?`, [id]);
        if (Number(used?.c) > 0) {
            return res.status(400).json({
                success: false,
                message: 'Barang sudah punya riwayat unit/stok. Nonaktifkan saja, jangan hapus.'
            });
        }
        await dbRunP(`DELETE FROM warehouse_items WHERE id = ?`, [id]);
        res.json({ success: true });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/items delete:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal menghapus barang' });
    }
});

router.post('/admin/warehouse/inbound', verifyToken, requireAdmin, denyAreaManager, async (req, res) => {
    const itemId = parseInt(req.body.item_id, 10);
    const quantity = parseInt(req.body.quantity, 10);
    if (!Number.isInteger(itemId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 5000) {
        return res.status(400).json({ success: false, message: 'item_id dan quantity (1-5000) wajib valid' });
    }
    const reference = String(req.body.reference ?? '').trim().slice(0, 200);
    const notes = String(req.body.notes ?? '').trim().slice(0, 500);
    try {
        const now = getLocalTimestamp();
        const tenantId = hasTenantContext() ? getTenantId() : 1;
        const item = await dbGetP(`SELECT id FROM warehouse_items WHERE id = ? AND is_active = 1`, [itemId]);
        if (!item) return res.status(400).json({ success: false, message: 'Master barang tidak ditemukan atau nonaktif' });
        const { lastID: batchId } = await dbRunP(
            `INSERT INTO warehouse_inbound_batches (item_id, quantity, reference, notes, created_at, tenant_id) VALUES (?,?,?,?,?,?)`,
            [itemId, quantity, reference, notes, now, tenantId]
        );
        const units = [];
        for (let i = 0; i < quantity; i++) {
            let inserted = false;
            for (let attempt = 0; attempt < 8 && !inserted; attempt++) {
                try {
                    const code = genWarehousePublicCode();
                    const r = await dbRunP(
                        `INSERT INTO warehouse_units (item_id, inbound_batch_id, public_code, status, created_at, tenant_id) VALUES (?,?,?, 'in_stock', ?, ?)`,
                        [itemId, batchId, code, now, tenantId]
                    );
                    units.push({ id: r.lastID, public_code: code });
                    inserted = true;
                } catch (err) {
                    if (!String(err.message).includes('UNIQUE')) throw err;
                }
            }
            if (!inserted) throw new Error('Gagal menghasilkan kode unik');
        }
        res.json({ success: true, batch_id: batchId, units, print_url: `/admin/warehouse/cetak-qr/${batchId}` });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/inbound:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal menyimpan barang masuk' });
    }
});

router.get('/admin/warehouse/inbound-history', verifyToken, requireAdmin, async (req, res) => {
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
    try {
        const rows = await dbAllP(
            `SELECT b.id, b.item_id, b.quantity, b.reference, b.notes, b.created_at,
                    i.name AS item_name, i.unit,
                    (SELECT COUNT(*) FROM warehouse_units u WHERE u.inbound_batch_id = b.id AND u.status = 'out') AS units_out,
                    (SELECT COUNT(*) FROM warehouse_units u WHERE u.inbound_batch_id = b.id AND u.status = 'in_stock') AS units_in_stock
             FROM warehouse_inbound_batches b
             JOIN warehouse_items i ON i.id = b.item_id
             ORDER BY b.created_at DESC, b.id DESC
             LIMIT ?`,
            [limit]
        );
        res.json({ success: true, rows });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/inbound-history:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat riwayat masuk' });
    }
});

router.put('/admin/warehouse/inbound-batches/:id', verifyToken, requireAdmin, denyAreaManager, async (req, res) => {
    const batchId = parseInt(req.params.id, 10);
    if (!Number.isInteger(batchId)) return res.status(400).json({ success: false, message: 'ID batch tidak valid' });
    const reference = String(req.body.reference ?? '').trim().slice(0, 200);
    const notes = String(req.body.notes ?? '').trim().slice(0, 500);
    try {
        const batch = await dbGetP(`SELECT * FROM warehouse_inbound_batches WHERE id = ?`, [batchId]);
        if (!batch) return res.status(404).json({ success: false, message: 'Batch tidak ditemukan' });
        const outRow = await dbGetP(`SELECT COUNT(*) AS c FROM warehouse_units WHERE inbound_batch_id = ? AND status = 'out'`, [batchId]);
        const unitsOut = Number(outRow?.c) || 0;
        if (unitsOut > 0) {
            await dbRunP(`UPDATE warehouse_inbound_batches SET reference = ?, notes = ? WHERE id = ?`, [reference, notes, batchId]);
            return res.json({
                success: true,
                partial: true,
                message: 'Hanya referensi & catatan yang diubah (batch sudah ada unit yang keluar).'
            });
        }
        const itemId = req.body.item_id != null && req.body.item_id !== '' ? parseInt(req.body.item_id, 10) : batch.item_id;
        const quantity = req.body.quantity != null && req.body.quantity !== '' ? parseInt(req.body.quantity, 10) : batch.quantity;
        if (!Number.isInteger(itemId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 5000) {
            return res.status(400).json({ success: false, message: 'Barang dan jumlah (1-5000) harus valid' });
        }
        const itemOk = await dbGetP(`SELECT id FROM warehouse_items WHERE id = ? AND is_active = 1`, [itemId]);
        if (!itemOk) return res.status(400).json({ success: false, message: 'Master barang tidak ditemukan atau nonaktif' });
        const oldQ = Number(batch.quantity) || 0;
        if (quantity < oldQ) {
            const toRemove = oldQ - quantity;
            const victims = await dbAllP(
                `SELECT id FROM warehouse_units WHERE inbound_batch_id = ? AND status = 'in_stock' ORDER BY id DESC LIMIT ?`,
                [batchId, toRemove]
            );
            if (victims.length < toRemove) {
                return res.status(400).json({ success: false, message: 'Tidak bisa mengurangi qty melebihi unit yang masih di gudang.' });
            }
            for (const v of victims) await dbRunP(`DELETE FROM warehouse_units WHERE id = ?`, [v.id]);
        } else if (quantity > oldQ) {
            const add = quantity - oldQ;
            const now = getLocalTimestamp();
            const tenantId = hasTenantContext() ? getTenantId() : 1;
            for (let i = 0; i < add; i++) {
                let inserted = false;
                for (let attempt = 0; attempt < 8 && !inserted; attempt++) {
                    try {
                        await dbRunP(
                            `INSERT INTO warehouse_units (item_id, inbound_batch_id, public_code, status, created_at, tenant_id) VALUES (?,?,?, 'in_stock', ?, ?)`,
                            [itemId, batchId, genWarehousePublicCode(), now, tenantId]
                        );
                        inserted = true;
                    } catch (err) {
                        if (!String(err.message).includes('UNIQUE')) throw err;
                    }
                }
                if (!inserted) throw new Error('Gagal menghasilkan kode unik');
            }
        }
        await dbRunP(
            `UPDATE warehouse_inbound_batches SET item_id = ?, quantity = ?, reference = ?, notes = ? WHERE id = ?`,
            [itemId, quantity, reference, notes, batchId]
        );
        await dbRunP(`UPDATE warehouse_units SET item_id = ? WHERE inbound_batch_id = ?`, [itemId, batchId]);
        res.json({ success: true });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/inbound-batches put:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal mengubah batch' });
    }
});

router.delete('/admin/warehouse/inbound-batches/:id', verifyToken, requireAdmin, denyAreaManager, async (req, res) => {
    const batchId = parseInt(req.params.id, 10);
    if (!Number.isInteger(batchId)) return res.status(400).json({ success: false, message: 'ID batch tidak valid' });
    try {
        const batch = await dbGetP(`SELECT id FROM warehouse_inbound_batches WHERE id = ?`, [batchId]);
        if (!batch) return res.status(404).json({ success: false, message: 'Batch tidak ditemukan' });
        const outRow = await dbGetP(`SELECT COUNT(*) AS c FROM warehouse_units WHERE inbound_batch_id = ? AND status = 'out'`, [batchId]);
        if (Number(outRow?.c) > 0) {
            return res.status(400).json({
                success: false,
                message: 'Tidak bisa menghapus: sudah ada unit dari batch ini yang keluar (sudah di-scan keluar).'
            });
        }
        await dbRunP(`DELETE FROM warehouse_units WHERE inbound_batch_id = ?`, [batchId]);
        await dbRunP(`DELETE FROM warehouse_inbound_batches WHERE id = ?`, [batchId]);
        res.json({ success: true });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/inbound-batches delete:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal menghapus batch' });
    }
});

router.get('/admin/warehouse/employees', verifyToken, requireAdmin, async (_req, res) => {
    try {
        const rows = await dbAllP(
            `SELECT id, nama_lengkap, nik, jabatan, public_code, status
             FROM employees
             WHERE status = 'aktif'
             ORDER BY nama_lengkap COLLATE NOCASE`
        );
        res.json({ success: true, employees: rows });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/employees:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat karyawan' });
    }
});

router.get('/admin/warehouse/employee-lookup', verifyToken, requireAdmin, async (req, res) => {
    try {
        const parsed = parseEmployeeScanForWarehouseMobile(req.query.code ?? req.query.qr ?? '');
        if (!parsed) return res.status(400).json({ success: false, message: 'Kode QR karyawan tidak valid.' });
        const row =
            parsed.kind === 'id'
                ? await dbGetP(`SELECT id, nama_lengkap, nik, jabatan, public_code, status FROM employees WHERE id = ?`, [parsed.value])
                : await dbGetP(
                      `SELECT id, nama_lengkap, nik, jabatan, public_code, status FROM employees WHERE UPPER(TRIM(public_code)) = ?`,
                      [parsed.value]
                  );
        if (!row) return res.status(404).json({ success: false, message: 'Karyawan tidak ditemukan.' });
        if (row.status !== 'aktif') return res.status(400).json({ success: false, message: 'Karyawan tidak aktif.' });
        res.json({ success: true, employee: row });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/employee-lookup:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal membaca QR karyawan' });
    }
});

router.post('/admin/warehouse/outbound-scan', verifyToken, requireAdmin, denyAreaManager, async (req, res) => {
    const code = normalizeWarehouseScan(req.body.code ?? req.body.qr ?? '').toUpperCase();
    if (!code) return res.status(400).json({ success: false, message: 'Kode QR / barcode kosong' });
    if (code.startsWith('EMP')) {
        return res.status(400).json({ success: false, message: 'Ini kode karyawan. Scan di kolom karyawan terlebih dahulu.' });
    }
    const outboundNotes = String(req.body.notes ?? '').trim().slice(0, 500);
    try {
        const empResult = await resolveWarehouseEmployee(req.body || {});
        if (empResult.error) {
            return res.status(empResult.error.status).json({ success: false, message: empResult.error.message });
        }
        let recipient = String(req.body.recipient ?? req.body.penerima ?? '').trim().slice(0, 200);
        let outboundEmployeeId = null;
        if (empResult.employee) {
            outboundEmployeeId = empResult.employee.id;
            recipient = empResult.employee.nama_lengkap;
        }
        if (!recipient) {
            return res.status(400).json({ success: false, message: 'Scan QR karyawan atau isi nama penerima terlebih dahulu.' });
        }
        const row = await dbGetP(
            `SELECT u.id, u.public_code, u.status, u.item_id, i.name AS item_name
             FROM warehouse_units u
             JOIN warehouse_items i ON i.id = u.item_id
             WHERE UPPER(TRIM(u.public_code)) = ?`,
            [code]
        );
        if (!row) return res.status(404).json({ success: false, message: 'Kode tidak dikenali. Pastikan QR unit benar.' });
        if (row.status !== 'in_stock') {
            return res.status(400).json({ success: false, message: `Unit sudah pernah keluar (${row.public_code}).` });
        }
        await dbRunP(
            `UPDATE warehouse_units SET status = 'out', outbound_at = ?, outbound_recipient = ?, outbound_notes = ?, outbound_employee_id = ? WHERE id = ?`,
            [getLocalTimestamp(), recipient, outboundNotes, outboundEmployeeId, row.id]
        );
        res.json({
            success: true,
            unit: {
                public_code: row.public_code,
                item_name: row.item_name,
                recipient,
                employee_id: outboundEmployeeId
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/outbound-scan:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memproses barang keluar' });
    }
});

router.get('/admin/warehouse/outbound-history', verifyToken, requireAdmin, async (req, res) => {
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
    try {
        const rows = await dbAllP(
            `SELECT u.id, u.public_code, u.outbound_at, u.outbound_recipient, u.outbound_notes,
                    u.outbound_employee_id, i.name AS item_name,
                    e.nama_lengkap AS employee_name, e.nik AS employee_nik, e.jabatan AS employee_jabatan
             FROM warehouse_units u
             JOIN warehouse_items i ON i.id = u.item_id
             LEFT JOIN employees e ON e.id = u.outbound_employee_id
             WHERE u.status = 'out' AND u.outbound_at IS NOT NULL
             ORDER BY u.outbound_at DESC, u.id DESC
             LIMIT ?`,
            [limit]
        );
        res.json({ success: true, rows });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/outbound-history:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat riwayat keluar' });
    }
});

router.get('/admin/warehouse/report-summary', verifyToken, requireAdmin, async (_req, res) => {
    try {
        const items = await dbAllP(
            `SELECT i.id, i.name, i.unit, i.low_stock_threshold,
                    (SELECT COUNT(*) FROM warehouse_units u WHERE u.item_id = i.id AND u.status = 'in_stock') AS stock_in,
                    (SELECT COUNT(*) FROM warehouse_units u WHERE u.item_id = i.id AND u.status = 'out') AS stock_out
             FROM warehouse_items i
             WHERE i.is_active = 1
             ORDER BY i.name COLLATE NOCASE`
        );
        const lowStock = items.filter((r) => Number(r.stock_in) <= Number(r.low_stock_threshold));
        const inboundTotal = await dbGetP(`SELECT COUNT(*) AS c FROM warehouse_inbound_batches`, []);
        const unitsTotal = await dbGetP(`SELECT COUNT(*) AS c FROM warehouse_units`, []);
        res.json({
            success: true,
            items,
            lowStock,
            totals: {
                inbound_batches: inboundTotal?.c || 0,
                units: unitsTotal?.c || 0
            }
        });
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/report-summary:', error);
        res.status(500).json({ success: false, message: error.message || 'Gagal memuat laporan gudang' });
    }
});

router.get('/admin/warehouse/export/laporan.xlsx', verifyToken, requireAdmin, async (_req, res) => {
    try {
        const ExcelJS = require('exceljs');
        const items = await dbAllP(
            `SELECT i.id, i.name, i.unit, i.low_stock_threshold,
                    (SELECT COUNT(*) FROM warehouse_units u WHERE u.item_id = i.id AND u.status = 'in_stock') AS stock_in,
                    (SELECT COUNT(*) FROM warehouse_units u WHERE u.item_id = i.id AND u.status = 'out') AS stock_out
             FROM warehouse_items i
             WHERE i.is_active = 1
             ORDER BY i.name COLLATE NOCASE`
        );
        const workbook = new ExcelJS.Workbook();
        const ws = workbook.addWorksheet('Stok');
        ws.columns = [
            { header: 'Nama Barang', key: 'name', width: 36 },
            { header: 'Satuan', key: 'unit', width: 12 },
            { header: 'Stok (unit masuk)', key: 'in', width: 18 },
            { header: 'Sudah keluar', key: 'out', width: 14 },
            { header: 'Batas stok tipis', key: 'low', width: 18 },
            { header: 'Status', key: 'st', width: 16 }
        ];
        ws.getRow(1).font = { bold: true };
        for (const row of items) {
            const stockIn = Number(row.stock_in) || 0;
            const low = Number(row.low_stock_threshold) || 0;
            ws.addRow({
                name: row.name,
                unit: row.unit || '-',
                in: stockIn,
                out: Number(row.stock_out) || 0,
                low,
                st: stockIn <= low ? 'STOK TIPIS' : 'OK'
            });
        }
        const fname = `laporan-gudang-${new Date().toISOString().split('T')[0]}.xlsx`;
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        logger.error('[mobile-adapter] admin/warehouse/export:', error);
        res.status(500).json({ success: false, message: error.message || 'Export gagal' });
    }
});

// --- Tagihan (placeholder aman) ---
router.get('/invoices', verifyToken, allowFieldOps, (req, res) => {
    res.json({ success: true, data: [] });
});

// --- Aksi: restart koneksi (placeholder — bisa dihubungkan ke Mikrotik nanti) ---
router.post('/action/restart', verifyToken, requireTechnician, (req, res) => {
    res.json({ success: true, message: 'Permintaan restart dicatat (otomatisasi server dapat ditambahkan)' });
});

module.exports = router;
