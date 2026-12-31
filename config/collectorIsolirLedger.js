/**
 * Ledger isolir kolektor:
 * - Angka Isolir menu utama = HANYA bulan kalender yang sedang dilihat.
 *   Contoh: 15 Isolir di Januari → 1 Februari Isolir menu = 0 (bulan baru).
 * - Jarak Isolir → Nonaktif = 2 bulan kalender. Jika dalam 2 bulan pelanggan
 *   BELUM aktif lagi (masih Isolir/suspended), otomatis jadi Nonaktif.
 *   Contoh: isolir Oktober → Desember Nonaktif. Rekap Oktober tetap ada.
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
const PREPARE_VIEW_TTL_MS = 45000;
const _prepareViewDoneAt = new Map();
const _prepareViewLocks = new Map();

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
 * Cari bulan Isolir paling awal dari notifikasi / activity (untuk rekap histori).
 * @returns {Promise<Map<number, {year:number, month:number}>>}
 */
async function loadEarliestIsolirMonthsFromHistory(db, tenantId, customerIds) {
    const tid = parseInt(tenantId, 10);
    const ids = (customerIds || [])
        .map((x) => parseInt(x, 10))
        .filter((n) => Number.isFinite(n) && n > 0);
    /** @type {Map<number, {year:number, month:number, at:string}>} */
    const earliest = new Map();
    if (!Number.isFinite(tid) || !ids.length) return earliest;

    const remember = (customerId, atRaw, y, m) => {
        const cid = Number(customerId);
        if (!Number.isFinite(cid) || !ids.includes(cid)) return;
        const year = Number(y);
        const month = Number(m);
        if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return;
        const at = String(atRaw || '');
        const prev = earliest.get(cid);
        if (!prev || at < prev.at || periodKey(year, month) < periodKey(prev.year, prev.month)) {
            earliest.set(cid, { year, month, at });
        }
    };

    // Notifikasi kolektor: ref_id = ISOLIR-{customerId}
    try {
        const refPh = ids.map(() => '?').join(',');
        const refs = ids.map((id) => `ISOLIR-${id}`);
        const notifRows = await dbAll(
            db,
            `SELECT ref_id, created_at,
                    CAST(strftime('%Y', created_at) AS INTEGER) AS y,
                    CAST(strftime('%m', created_at) AS INTEGER) AS m
             FROM collector_field_notifications
             WHERE kind = 'ISOLIR'
               AND ref_id IN (${refPh})`,
            refs
        );
        for (const r of notifRows) {
            const m = String(r.ref_id || '').match(/^ISOLIR-(\d+)$/i);
            if (!m) continue;
            remember(m[1], r.created_at, r.y, r.m);
        }
    } catch (_) {
        /* tabel/kolom bisa berbeda di DB lama */
    }

    // Activity log isolir (metadata JSON atau description mengandung id)
    try {
        const actRows = await dbAll(
            db,
            `SELECT description, metadata, created_at,
                    CAST(strftime('%Y', created_at) AS INTEGER) AS y,
                    CAST(strftime('%m', created_at) AS INTEGER) AS m
             FROM activity_logs
             WHERE (tenant_id = ? OR tenant_id IS NULL)
               AND (
                 LOWER(COALESCE(action,'')) LIKE '%isolir%'
                 OR LOWER(COALESCE(description,'')) LIKE '%isolir%'
               )
             ORDER BY id ASC
             LIMIT 5000`,
            [tid]
        );
        for (const r of actRows) {
            let cid = null;
            try {
                const meta = r.metadata ? JSON.parse(r.metadata) : null;
                if (meta && meta.customer_id != null) cid = Number(meta.customer_id);
                else if (meta && meta.customerId != null) cid = Number(meta.customerId);
            } catch (_) {}
            if (!Number.isFinite(cid)) {
                const m = String(r.description || '').match(
                    /(?:customer|pelanggan)\s*#?\s*(\d+)/i
                );
                if (m) cid = Number(m[1]);
            }
            if (Number.isFinite(cid)) remember(cid, r.created_at, r.y, r.m);
        }
    } catch (_) {
        /* ignore */
    }

    const out = new Map();
    for (const [cid, v] of earliest) out.set(cid, { year: v.year, month: v.month });
    return out;
}

/**
 * Isi rekap Isolir dari histori notifikasi/activity (bulan kejadian asli).
 * Idempotent — tidak menimpa bulan yang sudah ada.
 */
async function backfillIsolirRekapFromHistory(billingManager, tenantId, customerIds) {
    const tid = parseInt(tenantId, 10);
    if (!Number.isFinite(tid) || tid <= 0) return 0;
    await ensureTable(billingManager);
    const db = getDb(billingManager);
    const ids = (customerIds || [])
        .map((x) => parseInt(x, 10))
        .filter((n) => Number.isFinite(n) && n > 0);
    if (!ids.length) return 0;

    const earliest = await loadEarliestIsolirMonthsFromHistory(db, tid, ids);
    let inserted = 0;
    for (const [cid, ym] of earliest) {
        await recordIsolir(billingManager, cid, tid, {
            year: ym.year,
            month: ym.month,
            by: 'history',
            reason: 'Rekap Isolir dari histori'
        });
        inserted += 1;
    }
    return inserted;
}

/**
 * Perbaiki backfill yang salah masuk ke bulan berjalan:
 * pindahkan ke bulan sebelumnya agar rekap bulan lalu tidak kosong
 * (menu bulan berjalan tetap 0 sampai ada Isolir baru di bulan itu).
 */
async function repairMisplacedCurrentMonthBackfill(billingManager, tenantId) {
    const tid = parseInt(tenantId, 10);
    if (!Number.isFinite(tid) || tid <= 0) return 0;
    await ensureTable(billingManager);
    const db = getDb(billingManager);
    const cal = calendarNow();
    const prev = shiftPeriod(cal.year, cal.month, -1);

    const rows = await dbAll(
        db,
        `SELECT id, customer_id FROM customer_isolir_ledger
         WHERE tenant_id = ?
           AND year = ? AND month = ?
           AND rolled_to_nonaktif_at IS NULL
           AND LOWER(TRIM(COALESCE(isolir_by,''))) = 'backfill'`,
        [tid, cal.year, cal.month]
    );
    if (!rows.length) return 0;

    let moved = 0;
    for (const row of rows) {
        const cid = Number(row.customer_id);
        // Sudah punya ledger di bulan lain? jangan pindah.
        const other = await dbAll(
            db,
            `SELECT id FROM customer_isolir_ledger
             WHERE tenant_id = ? AND customer_id = ?
               AND NOT (year = ? AND month = ?)
             LIMIT 1`,
            [tid, cid, cal.year, cal.month]
        );
        if (other.length) continue;

        // Target bulan sudah terisi → hapus baris backfill bulan ini.
        const existsPrev = await dbAll(
            db,
            `SELECT id FROM customer_isolir_ledger
             WHERE tenant_id = ? AND customer_id = ? AND year = ? AND month = ?
             LIMIT 1`,
            [tid, cid, prev.year, prev.month]
        );
        if (existsPrev.length) {
            await dbRun(db, `DELETE FROM customer_isolir_ledger WHERE id = ?`, [row.id]);
            moved += 1;
            continue;
        }

        await dbRun(
            db,
            `UPDATE customer_isolir_ledger
             SET year = ?, month = ?,
                 reason = COALESCE(reason, 'Rekap Isolir bulan sebelumnya'),
                 updated_at = datetime('now','localtime')
             WHERE id = ?`,
            [prev.year, prev.month, row.id]
        );
        moved += 1;
    }
    if (moved > 0) {
        logger.info(
            `[isolir-ledger] repair backfill tenant=${tid} moved=${moved} -> ${prev.year}-${prev.month}`
        );
    }
    return moved;
}

/**
 * Backfill: pelanggan suspended tanpa ledger open.
 * Bulan yang dicatat = bulan Isolir dari histori bila ada; jika tidak ada,
 * pakai BULAN SEBELUMNYA (bukan bulan berjalan) supaya:
 * - rekap bulan lalu terisi
 * - menu Isolir bulan berjalan tetap mulai dari 0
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
    const prev = shiftPeriod(cal.year, cal.month, -1);
    const earliest = await loadEarliestIsolirMonthsFromHistory(
        db,
        tid,
        custRows.map((r) => r.id)
    );

    let inserted = 0;
    for (const row of custRows) {
        const fromHistory = earliest.get(Number(row.id));
        const year = fromHistory ? fromHistory.year : prev.year;
        const month = fromHistory ? fromHistory.month : prev.month;
        await recordIsolir(billingManager, row.id, tid, {
            year,
            month,
            by: fromHistory ? 'history' : 'backfill',
            reason: fromHistory
                ? 'Rekap Isolir dari histori'
                : 'Backfill Isolir ke rekap bulan sebelumnya'
        });
        inserted += 1;
    }
    return inserted;
}

/**
 * Isolir yang sudah lewat 2 bulan dan pelanggan BELUM aktif lagi → Nonaktif otomatis.
 *
 * Aturan:
 * - Jam mulai dari Isolir PERTAMA di episode yang masih terbuka (MIN bulan ledger yang belum di-roll).
 * - Jika sekarang >= bulan_pertama + 2 dan status masih suspended/isolir → set inactive.
 * - Isolir ulang tanpa sempat aktif lagi TIDAK menunda Nonaktif.
 * - Kalau sudah sempat aktif lalu Isolir lagi, episode lama sudah di-roll, jadi episode baru
 *   dihitung dari bulan Isolir yang masih terbuka. Ledger lama yang sudah di-roll tidak dipakai.
 *
 * Contoh: Isolir Oktober, masih Isolir di Desember → Nonaktif otomatis.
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

        // 1) Tandai ledger yang sudah lewat cutoff sebagai rolled (rekap tetap ada).
        const pending = await dbAll(
            db,
            `SELECT id, customer_id, year, month
             FROM customer_isolir_ledger
             WHERE tenant_id = ?
               AND rolled_to_nonaktif_at IS NULL
               AND (year * 100 + month) <= ?`,
            [tid, cutoffKey]
        );
        if (pending.length) {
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
        }

        // 2) Semua yang masih Isolir/suspended: jika Isolir pertamanya sudah >= 2 bulan
        //    dan belum aktif lagi → Nonaktif otomatis.
        const agedRows = await dbAll(
            db,
            `SELECT customer_id, MIN(year * 100 + month) AS earliest_key
             FROM customer_isolir_ledger
             WHERE tenant_id = ?
               AND rolled_to_nonaktif_at IS NULL
             GROUP BY customer_id
             HAVING MIN(year * 100 + month) <= ?`,
            [tid, cutoffKey]
        );

        let inactivated = 0;
        for (const row of agedRows) {
            const cid = Number(row.customer_id);
            if (!Number.isFinite(cid)) continue;
            try {
                const customer = await billingManager.getCustomerById(cid);
                if (!customer) continue;
                const st = String(customer.status || '')
                    .toLowerCase()
                    .trim();
                // Sudah aktif lagi dalam 2 bulan → jangan Nonaktif.
                if (st === 'active' || st === 'aktif') continue;
                // Hanya yang masih Isolir / suspended yang dipaksa Nonaktif.
                if (st !== 'suspended' && st !== 'isolir') continue;

                // Roll sisa ledger terbuka milik pelanggan ini (episode selesai).
                await dbRun(
                    db,
                    `UPDATE customer_isolir_ledger
                     SET rolled_to_nonaktif_at = COALESCE(rolled_to_nonaktif_at, datetime('now','localtime')),
                         updated_at = datetime('now','localtime')
                     WHERE tenant_id = ?
                       AND customer_id = ?
                       AND rolled_to_nonaktif_at IS NULL`,
                    [tid, cid]
                );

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
            `[isolir-ledger] rollover tenant=${tid} ledgerRolled=${pending.length} inactive=${inactivated} cutoff<=${cutoffKey} now=${cal.year}-${cal.month} gap=${ISOLIR_TO_NONAKTIF_MONTHS}m`
        );
        return { rolled: pending.length, inactivated };
    })().finally(() => {
        _rolloverLocks.delete(tid);
    });

    _rolloverLocks.set(tid, job);
    return job;
}

function isPrepareForCollectorViewFresh(tenantId) {
    const tid = parseInt(tenantId, 10);
    if (!Number.isFinite(tid) || tid <= 0) return false;
    const last = _prepareViewDoneAt.get(tid);
    return !!(last && Date.now() - last < PREPARE_VIEW_TTL_MS);
}

async function prepareForCollectorView(billingManager, tenantId, mappedCustomerIds) {
    const tid = parseInt(tenantId, 10);
    if (!Number.isFinite(tid) || tid <= 0) return false;
    const last = _prepareViewDoneAt.get(tid);
    if (last && Date.now() - last < PREPARE_VIEW_TTL_MS) return false;
    const pending = _prepareViewLocks.get(tid);
    if (pending) {
        await pending;
        return false;
    }
    const ids = (mappedCustomerIds || [])
        .map((x) => parseInt(x, 10))
        .filter((n) => Number.isFinite(n) && n > 0);
    const job = (async () => {
        try {
            // 1) Rekap dari histori kejadian Isolir (bulan asli)
            await backfillIsolirRekapFromHistory(billingManager, tid, ids);
            // 2) Pindahkan backfill yang salah masuk bulan berjalan → bulan sebelumnya
            await repairMisplacedCurrentMonthBackfill(billingManager, tid);
            // 3) Suspended tanpa ledger → catat di bulan histori / bulan sebelumnya
            await backfillOpenSuspended(billingManager, tid, ids);
            // 4) Roll Isolir yang sudah lewat jarak 2 bulan → Nonaktif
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
        } finally {
            _prepareViewDoneAt.set(tid, Date.now());
        }
    })();
    _prepareViewLocks.set(tid, job);
    try {
        await job;
    } finally {
        if (_prepareViewLocks.get(tid) === job) _prepareViewLocks.delete(tid);
    }
    return true;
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
    backfillIsolirRekapFromHistory,
    repairMisplacedCurrentMonthBackfill,
    ensureMonthRollover,
    prepareForCollectorView,
    isPrepareForCollectorViewFresh,
    getIsolirCustomerIdSet,
    getNonaktifCustomerIdSet,
    calendarNow,
    shiftPeriod,
    rolloverCutoffKey
};
