/**
 * Ledger isolir kolektor:
 * - Angka Isolir menu utama = HANYA bulan kalender yang sedang dilihat.
 *   Contoh: 15 Isolir di Januari → 1 Februari Isolir menu = 0 (bulan baru).
 * - Jarak Isolir → Nonaktif = 2 bulan kalender. Contoh: isolir Januari
 *   masuk Nonaktif mulai Maret (status → inactive). Februari: tidak di Isolir
 *   menu, belum di Nonaktif; rekap Januari tetap ada di histori.
 * - Nonaktif = akumulasi tahunan (tidak di-reset tiap bulan).
 * - Baris ledger bulan lama tidak dihapus (rekap Isolir per bulan).
 */
const logger = require('./logger');

/** Berapa bulan Isolir bertahan sebelum pindah ke menu Nonaktif. */
const ISOLIR_TO_NONAKTIF_MONTHS = 2;

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS customer_isolir_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL,
    tenant_id INTEGER NOT NULL DEFAULT 1,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    isolir_at DATETIME NOT NULL DEFAULT (datetime('now','localtime')),
    isolir_by TEXT,
    reason TEXT,
    rolled_to_nonaktif_at DATETIME,
    created_at DATETIME DEFAULT (datetime('now','localtime')),
    updated_at DATETIME DEFAULT (datetime('now','localtime')),
    UNIQUE(customer_id, year, month, tenant_id)
)`;

let _tableReady = false;
let _tablePromise = null;
let _rolloverLocks = new Map();

function getDb(billingManager) {
    return billingManager && billingManager.db ? billingManager.db : null;
}

function calendarNow() {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() + 1 };
}

function periodKey(year, month) {
    return year * 100 + month;
}

/** Geser tahun+bulan kalender (delta bisa negatif). */
function shiftPeriod(year, month, deltaMonths) {
    let y = Number(year);
    let m = Number(month) + Number(deltaMonths);
    while (m <= 0) {
        m += 12;
        y -= 1;
    }
    while (m > 12) {
        m -= 12;
        y += 1;
    }
    return { year: y, month: m };
}

/** Batas periode yang sudah waktunya roll ke Nonaktif (inklusif). */
function rolloverCutoffKey(year, month) {
    const cut = shiftPeriod(year, month, -ISOLIR_TO_NONAKTIF_MONTHS);
    return periodKey(cut.year, cut.month);
}

function ensureTable(billingManager) {
    if (_tableReady) return Promise.resolve();
    if (_tablePromise) return _tablePromise;
    const db = getDb(billingManager);
    if (!db) return Promise.reject(new Error('DB tidak siap untuk isolir ledger'));
    _tablePromise = new Promise((resolve, reject) => {
        db.run(TABLE_SQL, (err) => {
            if (err) {
                _tablePromise = null;
                logger.error('[isolir-ledger] ensure table:', err.message);
                return reject(err);
            }
            db.run(
                'CREATE INDEX IF NOT EXISTS idx_isolir_ledger_tenant_ym ON customer_isolir_ledger(tenant_id, year, month)',
                () => {
                    db.run(
                        'CREATE INDEX IF NOT EXISTS idx_isolir_ledger_customer ON customer_isolir_ledger(customer_id, tenant_id)',
                        () => {
                            _tableReady = true;
                            resolve();
                        }
                    );
                }
            );
        });
    });
    return _tablePromise;
}

function dbAll(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
}

function dbRun(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
}

/**
 * Catat isolir untuk bulan kalender saat ini (atau periode yang diberikan).
 * Idempotent per (customer, tenant, year, month).
 */
async function recordIsolir(billingManager, customerId, tenantId, opts = {}) {
    const cid = parseInt(customerId, 10);
    const tid = parseInt(tenantId, 10);
    if (!Number.isFinite(cid) || cid <= 0 || !Number.isFinite(tid) || tid <= 0) return null;
    await ensureTable(billingManager);
    const db = getDb(billingManager);
    const cal = calendarNow();
    const year = Number.isFinite(Number(opts.year)) ? Number(opts.year) : cal.year;
    const month = Number.isFinite(Number(opts.month)) ? Number(opts.month) : cal.month;
    const reason = opts.reason != null ? String(opts.reason).trim().slice(0, 400) : null;
    const isolirBy = opts.by != null ? String(opts.by).trim().slice(0, 120) : null;
    await dbRun(
        db,
        `INSERT INTO customer_isolir_ledger
            (customer_id, tenant_id, year, month, isolir_by, reason, rolled_to_nonaktif_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, datetime('now','localtime'))
         ON CONFLICT(customer_id, year, month, tenant_id) DO UPDATE SET
           isolir_by = COALESCE(excluded.isolir_by, customer_isolir_ledger.isolir_by),
           reason = COALESCE(excluded.reason, customer_isolir_ledger.reason),
           updated_at = datetime('now','localtime')`,
        [cid, tid, year, month, isolirBy, reason]
    );
    return { customer_id: cid, tenant_id: tid, year, month };
}

/**
 * Backfill: pelanggan yang masih suspended tanpa ledger "open" dicatat di bulan berjalan.
 * Tidak langsung di-roll saat deploy — baru pindah Nonaktif setelah jarak 2 bulan.
 */
async function backfillOpenSuspended(billingManager, tenantId, customerIds) {
    const tid = parseInt(tenantId, 10);
    if (!Number.isFinite(tid) || tid <= 0) return 0;
    await ensureTable(billingManager);
    const db = getDb(billingManager);
    const ids = (customerIds || [])
        .map((x) => parseInt(x, 10))
        .filter((n) => Number.isFinite(n) && n > 0);
    if (!ids.length) return 0;

    const openRows = await dbAll(
        db,
        `SELECT customer_id FROM customer_isolir_ledger
         WHERE tenant_id = ? AND rolled_to_nonaktif_at IS NULL`,
        [tid]
    );
    const hasOpen = new Set(openRows.map((r) => Number(r.customer_id)));
    const need = ids.filter((id) => !hasOpen.has(id));
    if (!need.length) return 0;

    const placeholders = need.map(() => '?').join(',');
    const custRows = await dbAll(
        db,
        `SELECT id
         FROM customers
         WHERE tenant_id = ?
           AND id IN (${placeholders})
           AND LOWER(TRIM(COALESCE(status,''))) IN ('suspended','isolir')`,
        [tid, ...need]
    );

    const cal = calendarNow();
    let inserted = 0;
    for (const row of custRows) {
        await recordIsolir(billingManager, row.id, tid, {
            year: cal.year,
            month: cal.month,
            by: 'backfill',
            reason: 'Backfill isolir terbuka'
        });
        inserted += 1;
    }
    return inserted;
}

/**
 * Roll ledger yang sudah lewat jarak 2 bulan → Nonaktif.
 * Contoh: isolir Jan di-roll saat bulan kalender Maret (cutoff = Jan).
 * Pelanggan yang masih suspended diubah ke inactive.
 */
async function ensureMonthRollover(billingManager, tenantId) {
    const tid = parseInt(tenantId, 10);
    if (!Number.isFinite(tid) || tid <= 0) return { rolled: 0 };
    const existing = _rolloverLocks.get(tid);
    if (existing) return existing;

    const job = (async () => {
        await ensureTable(billingManager);
        const db = getDb(billingManager);
        const cal = calendarNow();
        const cutoffKey = rolloverCutoffKey(cal.year, cal.month);
        const pending = await dbAll(
            db,
            `SELECT id, customer_id, year, month
             FROM customer_isolir_ledger
             WHERE tenant_id = ?
               AND rolled_to_nonaktif_at IS NULL
               AND (year * 100 + month) <= ?`,
            [tid, cutoffKey]
        );
        if (!pending.length) return { rolled: 0 };

        const customerIds = [...new Set(pending.map((r) => Number(r.customer_id)).filter(Boolean))];
        await dbRun(
            db,
            `UPDATE customer_isolir_ledger
             SET rolled_to_nonaktif_at = datetime('now','localtime'),
                 updated_at = datetime('now','localtime')
             WHERE tenant_id = ?
               AND rolled_to_nonaktif_at IS NULL
               AND (year * 100 + month) <= ?`,
            [tid, cutoffKey]
        );

        // Jangan Nonaktif-kan jika masih ada Isolir lebih baru (isolir ulang).
        // Contoh: Isolir Jan + Isolir ulang Feb → di Maret hanya roll Jan;
        // pelanggan tetap Isolir sampai Feb juga lewat jarak 2 bulan (April).
        const newerOpenRows = await dbAll(
            db,
            `SELECT DISTINCT customer_id FROM customer_isolir_ledger
             WHERE tenant_id = ?
               AND rolled_to_nonaktif_at IS NULL
               AND (year * 100 + month) > ?`,
            [tid, cutoffKey]
        );
        const hasNewerOpen = new Set(
            newerOpenRows.map((r) => Number(r.customer_id)).filter(Boolean)
        );

        let inactivated = 0;
        for (const cid of customerIds) {
            try {
                if (hasNewerOpen.has(cid)) continue;
                const customer = await billingManager.getCustomerById(cid);
                if (!customer) continue;
                const st = String(customer.status || '')
                    .toLowerCase()
                    .trim();
                if (st !== 'suspended' && st !== 'isolir') continue;
                await billingManager.setCustomerStatusById(cid, 'inactive', {
                    skipIsolirLedger: true
                });
                inactivated += 1;
            } catch (e) {
                logger.warn(
                    `[isolir-ledger] gagal set inactive customer=${cid}: ${e && e.message}`
                );
            }
        }
        logger.info(
            `[isolir-ledger] rollover tenant=${tid} ledger=${pending.length} inactive=${inactivated} cutoff<=${cutoffKey} now=${cal.year}-${cal.month} gap=${ISOLIR_TO_NONAKTIF_MONTHS}m`
        );
        return { rolled: pending.length, inactivated };
    })().finally(() => {
        _rolloverLocks.delete(tid);
    });

    _rolloverLocks.set(tid, job);
    return job;
}

async function prepareForCollectorView(billingManager, tenantId, mappedCustomerIds) {
    const tid = parseInt(tenantId, 10);
    if (!Number.isFinite(tid) || tid <= 0) return;
    const ids = (mappedCustomerIds || [])
        .map((x) => parseInt(x, 10))
        .filter((n) => Number.isFinite(n) && n > 0);
    try {
        await backfillOpenSuspended(billingManager, tid, ids);
        await ensureMonthRollover(billingManager, tid);
        // Nonaktif: pastikan tidak tersisa tagihan unpaid sama sekali.
        if (typeof billingManager.cancelUnpaidInvoicesForInactiveCustomers === 'function') {
            await billingManager.cancelUnpaidInvoicesForInactiveCustomers(
                tid,
                'Nonaktif — tagihan dibatalkan otomatis'
            );
        }
    } catch (e) {
        logger.warn(`[isolir-ledger] prepareForCollectorView: ${e && e.message}`);
    }
}

/**
 * ID pelanggan untuk tab/menu Isolir pada periode yang dipilih.
 * - Bulan spesifik / default: HANYA ledger bulan itu (tiap ganti bulan angka
 *   Isolir periode baru mulai dari 0; rekap bulan lama tetap bisa dibuka).
 * - month 'all' / '0': rekap Isolir seluruh bulan dalam tahun itu.
 * Ledger tidak dihapus; roll ke Nonaktif tetap di ensureMonthRollover (+2 bulan).
 */
async function getIsolirCustomerIdSet(billingManager, tenantId, year, month) {
    const tid = parseInt(tenantId, 10);
    if (!Number.isFinite(tid)) {
        return new Set();
    }
    await ensureTable(billingManager);
    const db = getDb(billingManager);
    const cal = calendarNow();

    const explicitAll =
        String(month || '').toLowerCase() === 'all' || String(month) === '0';

    let y = parseInt(year, 10);
    if (!Number.isFinite(y)) y = cal.year;

    let rows;
    if (explicitAll) {
        rows = await dbAll(
            db,
            `SELECT DISTINCT customer_id FROM customer_isolir_ledger
             WHERE tenant_id = ? AND year = ?`,
            [tid, y]
        );
    } else {
        let m = parseInt(month, 10);
        if (!Number.isFinite(m) || m < 1 || m > 12) m = cal.month;
        rows = await dbAll(
            db,
            `SELECT DISTINCT customer_id FROM customer_isolir_ledger
             WHERE tenant_id = ? AND year = ? AND month = ?`,
            [tid, y, m]
        );
    }
    return new Set(rows.map((r) => Number(r.customer_id)).filter((n) => Number.isFinite(n)));
}

/**
 * Nonaktif = akumulasi (tidak reset tiap ganti bulan), tapi mengikuti jarak
 * Isolir → Nonaktif = ISOLIR_TO_NONAKTIF_MONTHS.
 *
 * Contoh jarak 2 bulan: isolir Januari → masuk Nonaktif mulai Maret.
 * Saat lihat Februari: belum masuk Nonaktif; Maret+ : masuk dan tetap terhitung.
 *
 * @param {number|string|null} [month] bulan 1–12, atau null/'all' = sampai akhir tahun
 */
async function getNonaktifCustomerIdSet(billingManager, tenantId, year, mappedCustomers, month = null) {
    const tid = parseInt(tenantId, 10);
    const y = parseInt(year, 10);
    const list = mappedCustomers || [];
    const inactiveNow = new Set(
        list
            .filter((c) => {
                const st = String(c.status || '')
                    .toLowerCase()
                    .trim();
                return st === 'inactive' || st === 'nonaktif';
            })
            .map((c) => Number(c.id))
            .filter((n) => Number.isFinite(n))
    );

    if (!Number.isFinite(tid) || !Number.isFinite(y) || inactiveNow.size === 0) {
        return inactiveNow;
    }

    await ensureTable(billingManager);
    const db = getDb(billingManager);

    const allYear =
        month == null ||
        month === '' ||
        String(month).toLowerCase() === 'all' ||
        String(month) === '0';
    const viewMonth = allYear ? 12 : Math.min(12, Math.max(1, parseInt(month, 10) || 12));
    const viewKey = periodKey(y, viewMonth);

    // Ledger isolir yang sudah di-roll: Nonaktif efektif = bulan isolir + jarak N bulan.
    const rows = await dbAll(
        db,
        `SELECT customer_id, year, month
         FROM customer_isolir_ledger
         WHERE tenant_id = ?
           AND rolled_to_nonaktif_at IS NOT NULL
           AND customer_id IN (${[...inactiveNow].map(() => '?').join(',')})`,
        [tid, ...inactiveNow]
    );

    /** @type {Map<number, number>} customerId → earliest effective nonaktif periodKey */
    const effectiveFrom = new Map();
    for (const r of rows) {
        const id = Number(r.customer_id);
        if (!Number.isFinite(id) || !inactiveNow.has(id)) continue;
        const eff = shiftPeriod(r.year, r.month, ISOLIR_TO_NONAKTIF_MONTHS);
        const key = periodKey(eff.year, eff.month);
        const prev = effectiveFrom.get(id);
        if (prev == null || key < prev) effectiveFrom.set(id, key);
    }

    const result = new Set();
    for (const id of inactiveNow) {
        const effKey = effectiveFrom.get(id);
        if (effKey != null) {
            // Sudah waktunya Nonaktif pada/ sebelum periode yang dilihat → akumulasi.
            if (effKey <= viewKey) result.add(id);
            continue;
        }
        // Inactive manual (tanpa ledger roll): tetap tampil (tidak bisa dihitung mundur dari jarak 2 bulan).
        result.add(id);
    }
    return result;
}

module.exports = {
    ISOLIR_TO_NONAKTIF_MONTHS,
    ensureTable,
    recordIsolir,
    backfillOpenSuspended,
    ensureMonthRollover,
    prepareForCollectorView,
    getIsolirCustomerIdSet,
    getNonaktifCustomerIdSet,
    calendarNow,
    shiftPeriod,
    rolloverCutoffKey
};
