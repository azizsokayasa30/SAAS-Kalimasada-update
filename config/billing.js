    const path = require('path');
    const fs = require('fs');
    const sqlite3 = require('sqlite3').verbose();
    const PaymentGatewayManager = require('./paymentGateway');
    const logger = require('./logger'); // Added logger import
    const { syncCustomerToRadius } = require('../utils/radiusCustomerSync');
    const { getCompanyHeader } = require('./message-templates');
    const { getSetting, getLocalTimestamp } = require('./settingsManager');
    const { getTenantId, hasTenantContext } = require('./platform/tenantContext');
const masterRecordGuard = require('./platform/masterRecordGuard');
const { ensureOltSchema } = require('../services/olt/oltSchema');
const { deleteCustomerRecord } = require('../utils/customerDelete');

    /** Diskon dari catatan admin: "… | Diskon: Rp 50.000 | …" (format id-ID) */
    function parseDiscountFromPaymentNotes(notes) {
        if (notes == null || notes === '') return 0;
        const m = String(notes).match(/Diskon:\s*Rp\s*([\d.\s\u00a0]+)/i);
        if (!m) return 0;
        const num = m[1].replace(/\./g, '').replace(/\s/g, '').replace(/,/g, '').trim();
        const n = parseInt(num, 10);
        return Number.isFinite(n) && n >= 0 ? n : 0;
    }

    function effectivePaymentDiscount(row) {
        const col = Number(row.discount_amount);
        if (Number.isFinite(col) && col > 0) return col;
        return parseDiscountFromPaymentNotes(row.notes);
    }

    /** Nilai tagihan dari invoice (bukan bruto kolom payments.amount). */
    function paymentInvoiceTagihan(row) {
        const inv = Number(row.invoice_amount);
        if (Number.isFinite(inv) && inv >= 0) return inv;
        return Number(row.amount) || 0;
    }

    /** Setelah diskon: dasar "Lunas Kolektor" di UI & kartu terima setoran. */
    function paymentJumlahSetelahDiskon(row) {
        const tag = paymentInvoiceTagihan(row);
        const disc = effectivePaymentDiscount(row);
        return Math.max(0, Math.round((tag - disc) * 100) / 100);
    }

    /** Pool setoran ke kasir per baris: jumlah setelah diskon dikurangi komisi kolektor. */
    function paymentRemittancePoolRp(row) {
        const j = paymentJumlahSetelahDiskon(row);
        const c = Number(row.commission_amount) || 0;
        return Math.max(0, Math.round((j - c) * 100) / 100);
    }

    /** Pembayaran kolektor via transfer — langsung ke kantor, bukan setoran tunai kolektor. */
    function isCollectorTransferPaymentMethod(method) {
        const m = String(method || '').trim().toLowerCase();
        if (!m) return false;
        return m === 'transfer' || m === 'transfer bank' || m === 'transfer_bank' || m.includes('transfer');
    }

    /** Kategori pengeluaran komisi kolektor (finance_categories). */
    const COLLECTOR_COMMISSION_EXPENSE_CATEGORY = 'BAYAR KERJASAMA';
    const COLLECTOR_COMMISSION_EXPENSE_DESC_PREFIX = 'Komisi Kolektor%';

    function paymentEligibleForCollectorRemittance(row) {
        if (isCollectorTransferPaymentMethod(row.payment_method)) return false;
        const st = row.remittance_status;
        return st == null || st === 'pending';
    }

    function sqlPaymentMethodIsTransfer(alias = 'p') {
        const pm = `LOWER(TRIM(COALESCE(${alias}.payment_method, '')))`;
        return `(${pm} IN ('transfer', 'transfer bank', 'transfer_bank') OR ${pm} LIKE '%transfer%')`;
    }

    /** Filter grup metode (cash/transfer/qris/…) — nilai DB tidak seragam. */
    function sqlPaymentMethodGroup(alias = 'p', group) {
        const g = String(group || '').trim().toLowerCase();
        if (!g) return '';
        const pm = `LOWER(TRIM(COALESCE(${alias}.payment_method, '')))`;
        const cashExpr = `(${pm} IN ('', 'cash', 'tunai') OR ${pm} LIKE '%cash%' OR ${pm} LIKE '%tunai%')`;
        const qrisExpr = `${pm} LIKE '%qris%'`;
        const onlineExpr = `(${pm} IN ('online', 'gateway') OR ${pm} LIKE '%online%' OR ${pm} LIKE '%gateway%')`;
        const adminExpr = `(${pm} IN ('manual_admin', 'admin kantor', 'admin') OR ${pm} LIKE '%manual_admin%')`;
        const ewalletExpr = `(${pm} LIKE '%ewallet%' OR ${pm} LIKE '%e-wallet%' OR ${pm} LIKE '%e_wallet%' OR ${pm} LIKE '%e wallet%')`;
        const transferExpr = sqlPaymentMethodIsTransfer(alias);
        switch (g) {
            case 'cash':
                return ` AND ${cashExpr} AND NOT ${transferExpr}`;
            case 'transfer':
                return ` AND ${transferExpr}`;
            case 'qris':
                return ` AND ${qrisExpr}`;
            case 'online':
                return ` AND ${onlineExpr}`;
            case 'manual_admin':
                return ` AND ${adminExpr}`;
            case 'ewallet':
                return ` AND ${ewalletExpr}`;
            case 'other':
                return ` AND NOT (${cashExpr} OR ${transferExpr} OR ${qrisExpr} OR ${onlineExpr} OR ${adminExpr} OR ${ewalletExpr})`;
            default:
                return '';
        }
    }

    function sqlCollectorCashRemittancePending(alias = 'p') {
        return `(NOT ${sqlPaymentMethodIsTransfer(alias)} AND (${alias}.remittance_status IS NULL OR ${alias}.remittance_status = 'pending'))`;
    }

    class BillingManager {
        constructor() {
            this.dbPath = path.join(__dirname, '../data/billing.db');
            this.paymentGateway = new PaymentGatewayManager();
            this._paymentsDiscountColumnEnsured = false;
            this._collectorPaymentColumnsEnsured = false;
            this._collectorPaymentsTableEnsured = false;
            this._collectorPaymentsTablePromise = null;
            this._customerIdColumnEnsured = false;
            this._paymentsProofColumnEnsured = false;
            this._remittanceNetAppliedEnsured = false;
            this._remittanceReceiptPaymentIdEnsured = false;
            this._incomeSourceColumnsEnsured = false;
            this._collectorAreaUniqueEnsured = false;
            this._collectorAreasAreaColumnEnsured = false;
            this._collectorAreasAreaColumnPromise = null;
            this.initDatabase();
            
            // Inisialisasi scheduler otomatis hapus foto usang (Umur > 60 Hari)
            this.autoCleanTwoMonthsOldPaymentProofs();
        }

        /** Pastikan kolom payments.discount_amount ada (ALTER bisa race dengan query pertama). */
        async _ensurePaymentsDiscountColumn() {
            if (this._paymentsDiscountColumnEnsured) return;
            await new Promise((resolve) => {
                this.db.run('ALTER TABLE payments ADD COLUMN discount_amount REAL DEFAULT 0', (err) => {
                    if (err && !String(err.message || '').toLowerCase().includes('duplicate')) {
                        try {
                            logger.warn('[billing] payments.discount_amount:', err.message);
                        } catch (_) {}
                    }
                    this._paymentsDiscountColumnEnsured = true;
                    resolve();
                });
            });
        }

        /** ID pelanggan 6 digit — SQLite tidak boleh ADD COLUMN … UNIQUE (gagal diam-diam di startup). */
        async _ensureCustomerIdColumn() {
            if (this._customerIdColumnEnsured) return;
            await new Promise((resolve) => {
                this.db.run('ALTER TABLE customers ADD COLUMN customer_id TEXT', (err) => {
                    if (err && !String(err.message || '').toLowerCase().includes('duplicate')) {
                        try {
                            logger.warn('[billing] customers.customer_id:', err.message);
                        } catch (_) {}
                    }
                    resolve();
                });
            });
            await new Promise((resolve) => {
                this.db.run(
                    'CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_customer_id ON customers(customer_id)',
                    () => resolve()
                );
            });
            try {
                await this.generateCustomerIdsForExistingCustomers();
            } catch (e) {
                try {
                    logger.warn('[billing] generate customer_id:', e.message);
                } catch (_) {}
            }
            this._customerIdColumnEnsured = true;
        }

        /** Kolom pembayaran kolektor di tabel payments (legacy DB sering belum punya). */
        async _ensureCollectorPaymentColumns() {
            if (this._collectorPaymentColumnsEnsured) return;
            const alters = [
                'ALTER TABLE payments ADD COLUMN collector_id INTEGER',
                'ALTER TABLE payments ADD COLUMN commission_amount DECIMAL(15,2) DEFAULT 0',
                "ALTER TABLE payments ADD COLUMN payment_type TEXT DEFAULT 'direct'",
                'ALTER TABLE payments ADD COLUMN remittance_status TEXT',
                'ALTER TABLE payments ADD COLUMN remittance_date DATETIME',
                'ALTER TABLE payments ADD COLUMN remittance_notes TEXT',
                'ALTER TABLE payments ADD COLUMN payment_proof TEXT'
            ];
            for (const sql of alters) {
                await new Promise((resolve) => {
                    this.db.run(sql, (err) => {
                        if (err && !String(err.message || '').toLowerCase().includes('duplicate')) {
                            try {
                                logger.warn('[billing] payments collector column:', err.message);
                            } catch (_) {}
                        }
                        resolve();
                    });
                });
            }
            await new Promise((resolve) => {
                this.db.run(
                    `UPDATE payments SET payment_type = 'direct' WHERE payment_type IS NULL OR TRIM(payment_type) = ''`,
                    () => resolve()
                );
            });
            await new Promise((resolve) => {
                this.db.run(
                    `UPDATE payments SET remittance_status = 'pending'
                     WHERE payment_type = 'collector' AND remittance_status IS NULL`,
                    () => resolve()
                );
            });
            this._collectorPaymentColumnsEnsured = true;
        }

        /**
         * Skema collector_payments: pastikan customer_id ada & invoice_id boleh NULL
         * (insert ringkasan pembayaran mobile/web tidak selalu mengirim invoice_id).
         */
        async _ensureCollectorPaymentsTableSchema() {
            if (this._collectorPaymentsTableEnsured) return;
            if (this._collectorPaymentsTablePromise) return this._collectorPaymentsTablePromise;
            this._collectorPaymentsTablePromise = (async () => {
                const run = (sql, params = []) =>
                    new Promise((resolve, reject) => {
                        this.db.run(sql, params, function (err) {
                            if (err) reject(err);
                            else resolve(this);
                        });
                    });
                const all = (sql, params = []) =>
                    new Promise((resolve, reject) => {
                        this.db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
                    });
                const get = (sql, params = []) =>
                    new Promise((resolve, reject) => {
                        this.db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
                    });

                await run(`CREATE TABLE IF NOT EXISTS collector_payments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collector_id INTEGER NOT NULL,
                    customer_id INTEGER,
                    invoice_id INTEGER,
                    amount DECIMAL(15,2) NOT NULL,
                    payment_amount DECIMAL(15,2),
                    commission_amount DECIMAL(15,2) DEFAULT 0,
                    payment_method TEXT DEFAULT 'cash',
                    payment_date DATETIME DEFAULT (datetime('now','localtime')),
                    collected_at DATETIME DEFAULT (datetime('now','localtime')),
                    notes TEXT,
                    status TEXT DEFAULT 'completed',
                    reference_number TEXT,
                    remittance_status TEXT,
                    remittance_id INTEGER,
                    paid_at DATETIME,
                    tenant_id INTEGER NOT NULL DEFAULT 1,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime'))
                )`);

                const optionalAlters = [
                    'ALTER TABLE collector_payments ADD COLUMN customer_id INTEGER',
                    'ALTER TABLE collector_payments ADD COLUMN payment_amount DECIMAL(15,2)',
                    'ALTER TABLE collector_payments ADD COLUMN commission_amount DECIMAL(15,2) DEFAULT 0',
                    'ALTER TABLE collector_payments ADD COLUMN collected_at DATETIME',
                    'ALTER TABLE collector_payments ADD COLUMN amount DECIMAL(15,2)',
                    'ALTER TABLE collector_payments ADD COLUMN remittance_status TEXT',
                    'ALTER TABLE collector_payments ADD COLUMN remittance_id INTEGER',
                    'ALTER TABLE collector_payments ADD COLUMN updated_at DATETIME',
                    'ALTER TABLE collector_payments ADD COLUMN reference_number TEXT',
                    'ALTER TABLE collector_payments ADD COLUMN paid_at DATETIME',
                    'ALTER TABLE collector_payments ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1',
                    'ALTER TABLE collector_payments ADD COLUMN payment_date DATETIME',
                    'ALTER TABLE collector_payments ADD COLUMN status TEXT DEFAULT \'completed\''
                ];
                for (const sql of optionalAlters) {
                    try {
                        await run(sql);
                    } catch (err) {
                        if (!String(err.message || '').toLowerCase().includes('duplicate')) {
                            try {
                                logger.warn('[billing] collector_payments column:', err.message);
                            } catch (_) {}
                        }
                    }
                }

                const cols = await all('PRAGMA table_info(collector_payments)');
                const invoiceCol = cols.find((c) => c.name === 'invoice_id');
                const needsNullableInvoice = invoiceCol && Number(invoiceCol.notnull) === 1;
                if (needsNullableInvoice) {
                    const colNames = cols.map((c) => c.name);
                    await run('BEGIN IMMEDIATE');
                    try {
                        await run(`CREATE TABLE collector_payments__schema_fix (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            collector_id INTEGER NOT NULL,
                            customer_id INTEGER,
                            invoice_id INTEGER,
                            amount DECIMAL(15,2) NOT NULL,
                            payment_amount DECIMAL(15,2),
                            commission_amount DECIMAL(15,2) DEFAULT 0,
                            payment_method TEXT DEFAULT 'cash',
                            payment_date DATETIME DEFAULT (datetime('now','localtime')),
                            collected_at DATETIME DEFAULT (datetime('now','localtime')),
                            notes TEXT,
                            status TEXT DEFAULT 'completed',
                            reference_number TEXT,
                            remittance_status TEXT,
                            remittance_id INTEGER,
                            paid_at DATETIME,
                            tenant_id INTEGER NOT NULL DEFAULT 1,
                            created_at DATETIME DEFAULT (datetime('now','localtime')),
                            updated_at DATETIME DEFAULT (datetime('now','localtime'))
                        )`);
                        const destCols = [
                            'id',
                            'collector_id',
                            'customer_id',
                            'invoice_id',
                            'amount',
                            'payment_amount',
                            'commission_amount',
                            'payment_method',
                            'payment_date',
                            'collected_at',
                            'notes',
                            'status',
                            'reference_number',
                            'remittance_status',
                            'remittance_id',
                            'paid_at',
                            'tenant_id',
                            'created_at',
                            'updated_at'
                        ];
                        const selectExprs = destCols.map((name) => {
                            if (colNames.includes(name)) return name;
                            if (name === 'tenant_id') return '1 AS tenant_id';
                            if (name === 'commission_amount') return '0 AS commission_amount';
                            if (name === 'status') return `'completed' AS status`;
                            return `NULL AS ${name}`;
                        });
                        await run(
                            `INSERT INTO collector_payments__schema_fix (${destCols.join(', ')})
                             SELECT ${selectExprs.join(', ')} FROM collector_payments`
                        );
                        await run('DROP TABLE collector_payments');
                        await run('ALTER TABLE collector_payments__schema_fix RENAME TO collector_payments');
                        await run(
                            'CREATE INDEX IF NOT EXISTS idx_collector_payments_collector_id ON collector_payments(collector_id)'
                        );
                        await run(
                            'CREATE INDEX IF NOT EXISTS idx_collector_payments_customer_id ON collector_payments(customer_id)'
                        );
                        await run(
                            'CREATE INDEX IF NOT EXISTS idx_collector_payments_invoice_id ON collector_payments(invoice_id)'
                        );
                        await run(
                            'CREATE INDEX IF NOT EXISTS idx_collector_payments_tenant_id ON collector_payments(tenant_id)'
                        );
                        await run('COMMIT');
                    } catch (rebuildErr) {
                        try {
                            await run('ROLLBACK');
                        } catch (_) {}
                        throw rebuildErr;
                    }
                } else {
                    try {
                        await run(
                            'CREATE INDEX IF NOT EXISTS idx_collector_payments_customer_id ON collector_payments(customer_id)'
                        );
                    } catch (_) {}
                }

                // Backfill customer_id dari invoice terkait (baris lama tanpa customer_id)
                try {
                    await run(`
                        UPDATE collector_payments
                        SET customer_id = (
                            SELECT i.customer_id FROM invoices i WHERE i.id = collector_payments.invoice_id
                        )
                        WHERE (customer_id IS NULL OR customer_id = 0)
                          AND invoice_id IS NOT NULL
                          AND EXISTS (SELECT 1 FROM invoices i WHERE i.id = collector_payments.invoice_id)
                    `);
                } catch (backfillErr) {
                    try {
                        logger.warn('[billing] collector_payments customer_id backfill:', backfillErr.message);
                    } catch (_) {}
                }

                // Sanity: pastikan kolom customer_id benar-benar ada
                const finalCols = await all('PRAGMA table_info(collector_payments)');
                if (!finalCols.some((c) => c.name === 'customer_id')) {
                    throw new Error('collector_payments.customer_id still missing after schema ensure');
                }
                const finalInvoice = finalCols.find((c) => c.name === 'invoice_id');
                if (finalInvoice && Number(finalInvoice.notnull) === 1) {
                    throw new Error('collector_payments.invoice_id still NOT NULL after schema ensure');
                }

                this._collectorPaymentsTableEnsured = true;
            })()
                .catch((err) => {
                    this._collectorPaymentsTablePromise = null;
                    throw err;
                })
                .then((v) => {
                    this._collectorPaymentsTablePromise = null;
                    return v;
                });

            return this._collectorPaymentsTablePromise;
        }

        /** Bukti transfer kolektor — wajib sebelum updatePaymentProof / cleanup worker. */
        async _ensurePaymentsProofColumn() {
            if (this._paymentsProofColumnEnsured) return;
            await new Promise((resolve) => {
                this.db.run('ALTER TABLE payments ADD COLUMN payment_proof TEXT', (err) => {
                    if (err && !String(err.message || '').toLowerCase().includes('duplicate')) {
                        try {
                            logger.warn('[billing] payments.payment_proof:', err.message);
                        } catch (_) {}
                    }
                    this._paymentsProofColumnEnsured = true;
                    resolve();
                });
            });
        }

        /**
         * Akumulasi net setoran ke kasir per baris payments (tanpa memecah baris untuk setoran parsial).
         * Memperbaiki baris legacy hasil INSERT split "[setoran parsial terima]".
         */
        async _ensureRemittanceNetAppliedColumn() {
            if (this._remittanceNetAppliedEnsured) return;
            await this._ensureCollectorPaymentColumns();
            await new Promise((resolve) => {
                this.db.run(
                    'ALTER TABLE payments ADD COLUMN remittance_net_applied REAL NOT NULL DEFAULT 0',
                    (err) => {
                        if (err && !String(err.message || '').toLowerCase().includes('duplicate')) {
                            try {
                                logger.warn('[billing] payments.remittance_net_applied:', err.message);
                            } catch (_) {}
                        }
                        resolve();
                    }
                );
            });
            try {
                await this._repairCollectorPartialSplitPaymentRows();
            } catch (e) {
                try {
                    logger.warn('[billing] repair partial split payments:', e.message);
                } catch (_) {}
            }
            await new Promise((resolve) => {
                this.db.run(
                    `UPDATE payments
                     SET remittance_net_applied = ROUND((amount - COALESCE(commission_amount, 0)) * 100) / 100.0
                     WHERE payment_type = 'collector'
                       AND remittance_status = 'remitted'
                       AND ABS(COALESCE(remittance_net_applied, 0)) < 0.00001`,
                    (err) => resolve()
                );
            });
            this._remittanceNetAppliedEnsured = true;
        }

        async _repairCollectorPartialSplitPaymentRows() {
            const dbAll = (sql, params = []) =>
                new Promise((resolve, reject) => {
                    this.db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
                });
            const dbGet = (sql, params = []) =>
                new Promise((resolve, reject) => {
                    this.db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
                });
            const dbRun = (sql, params = []) =>
                new Promise((resolve, reject) => {
                    this.db.run(sql, params, function (err) {
                        if (err) reject(err);
                        else resolve({ changes: this.changes });
                    });
                });
            for (let guard = 0; guard < 200; guard++) {
                const children = await dbAll(
                    `SELECT id, invoice_id, collector_id, amount, commission_amount, notes, remittance_status, remittance_date, remittance_notes
                     FROM payments
                     WHERE payment_type = 'collector'
                       AND COALESCE(notes, '') LIKE '%[setoran parsial terima]%'
                     ORDER BY id ASC
                     LIMIT 80`
                );
                if (!children.length) break;
                for (const ch of children) {
                    const root = await dbGet(
                        `SELECT id, amount, commission_amount, remittance_net_applied, remittance_status, remittance_date, remittance_notes
                         FROM payments
                         WHERE invoice_id = ? AND collector_id = ? AND payment_type = 'collector'
                         ORDER BY id ASC
                         LIMIT 1`,
                        [ch.invoice_id, ch.collector_id]
                    );
                    if (!root || root.id === ch.id) {
                        const cleaned = String(ch.notes || '')
                            .replace(/\[setoran parsial terima\]/gi, '')
                            .replace(/\s*\|\s*/g, ' | ')
                            .replace(/^\s*\|\s*|\s*\|\s*$/g, '')
                            .trim();
                        await dbRun(`UPDATE payments SET notes = ? WHERE id = ?`, [cleaned, ch.id]);
                        continue;
                    }
                    const chNet = (Number(ch.amount) || 0) - (Number(ch.commission_amount) || 0);
                    await dbRun(
                        `UPDATE payments SET
                            amount = amount + ?,
                            commission_amount = commission_amount + ?,
                            remittance_net_applied = COALESCE(remittance_net_applied, 0) + ?
                         WHERE id = ?`,
                        [Number(ch.amount) || 0, Number(ch.commission_amount) || 0, chNet, root.id]
                    );
                    if (ch.remittance_status === 'remitted' && ch.remittance_date) {
                        await dbRun(
                            `UPDATE payments SET remittance_date = COALESCE(remittance_date, ?) WHERE id = ?`,
                            [ch.remittance_date, root.id]
                        );
                        const rn = String(ch.remittance_notes || '').trim();
                        if (rn) {
                            await dbRun(
                                `UPDATE payments SET remittance_notes = CASE
                                    WHEN TRIM(COALESCE(remittance_notes, '')) = '' THEN ?
                                    ELSE TRIM(remittance_notes) || ' | ' || ? END
                                 WHERE id = ?`,
                                [rn, rn, root.id]
                            );
                        }
                    }
                    await dbRun(`DELETE FROM payments WHERE id = ?`, [ch.id]);
                    const r2 = await dbGet(
                        `SELECT amount, commission_amount, remittance_net_applied, remittance_status
                         FROM payments WHERE id = ?`,
                        [root.id]
                    );
                    if (r2) {
                        const net = (Number(r2.amount) || 0) - (Number(r2.commission_amount) || 0);
                        const applied = Number(r2.remittance_net_applied) || 0;
                        const done = net > 0 && applied + 0.01 >= net;
                        await dbRun(
                            `UPDATE payments SET remittance_status = ? WHERE id = ?`,
                            [done ? 'remitted' : 'pending', root.id]
                        );
                    }
                }
            }
        }

        // Hot-reload payment gateway configuration
        // Hot-reload payment gateway configuration
        async reloadPaymentGateway() {
            try {
                const result = await this.paymentGateway.reload();
                return result;
            } catch (e) {
                try { logger.error('[BILLING] Failed to reload payment gateways:', e.message); } catch (_) {}
                return { error: true, message: e.message };
            }
        }

        autoCleanTwoMonthsOldPaymentProofs() {
            // Cek secara sinkron 1 kali di awal, lalu jadwalkan tiap 24 jam
            const cleanUpTask = () => {
                try {
                    const sql = "SELECT id, payment_proof FROM payments WHERE payment_proof IS NOT NULL AND payment_date <= datetime('now','localtime', '-60 days')";
                    
                    this.db.all(sql, [], (err, rows) => {
                        if (err || !rows) return;
                        
                        rows.forEach(row => {
                            const proofPath = row.payment_proof; 
                            const fullPath = path.join(__dirname, '..', 'public', proofPath);
                            
                            if (fs.existsSync(fullPath)) {
                                fs.unlink(fullPath, (error) => {
                                    if (!error) {
                                        this.db.run("UPDATE payments SET payment_proof = NULL WHERE id = ?", [row.id]);
                                    }
                                });
                            } else {
                                this.db.run("UPDATE payments SET payment_proof = NULL WHERE id = ?", [row.id]);
                            }
                        });
                    });
                } catch (e) {
                    console.error("Payment proof cleanup worker err:", e);
                }
            };

            // Jalankan setelah sistem siap, lalu rutinkan tiap 24 Jam
            setTimeout(cleanUpTask, 15000); 
            setInterval(cleanUpTask, 24 * 60 * 60 * 1000); 
        }

        /**
         * Helper function untuk auto-sync status ke RADIUS
         * Dipanggil saat status customer berubah menjadi 'suspended' atau 'active'
         */
        async _autoSyncStatusToRadius(customer, oldStatus, newStatus) {
            try {
                if (
                    masterRecordGuard.isCurrentTenantMaster()
                    || masterRecordGuard.isCopiedOrigin(customer)
                    || masterRecordGuard.isDummyOrigin(customer)
                ) {
                    return;
                }
                const norm = (s) => String(s || '').toLowerCase();
                const from = norm(oldStatus);
                const to = norm(newStatus);
                if (from === to) return;

                const isInactive = (s) => s === 'inactive' || s === 'nonaktif';
                const isSuspended = (s) => s === 'suspended' || s === 'isolir';
                const serviceSuspension = require('./serviceSuspension');

                // Nonaktif → tolak auth / disable secret (bukan isolir captive)
                if (isInactive(to) && !isInactive(from)) {
                    logger.info(`[BILLING] Auto-disable network for nonaktif: ${customer.username}`);
                    await serviceSuspension.deactivateCustomerNetwork(
                        { ...customer, status: 'inactive' },
                        `Status ${from} → inactive`
                    );
                    return;
                }

                // Nonaktif → Aktif → restore auth + profil paket
                if (to === 'active' && isInactive(from)) {
                    logger.info(`[BILLING] Auto-enable network from nonaktif: ${customer.username}`);
                    await serviceSuspension.reactivateCustomerNetwork(
                        { ...customer, status: 'active' },
                        'Status inactive → active'
                    );
                    return;
                }

                // Nonaktif → Isolir: restore password dulu lalu pindah ke grup isolir
                if (isSuspended(to) && isInactive(from)) {
                    logger.info(`[BILLING] inactive → suspended: enable then isolir ${customer.username}`);
                    await serviceSuspension.reactivateCustomerNetwork(
                        { ...customer, status: 'active' },
                        'Prep isolir from inactive'
                    );
                    await serviceSuspension.suspendCustomerService(
                        { ...customer, status: 'suspended' },
                        'Status inactive → suspended',
                        { skipBillingStatus: true }
                    );
                    return;
                }

                if (isSuspended(to) && !isSuspended(from)) {
                    const { getUserAuthModeAsync } = require('./mikrotik');
                    const authMode = await getUserAuthModeAsync();
                    
                    if (authMode === 'radius') {
                        const pppUser = (customer.pppoe_username && String(customer.pppoe_username).trim()) || 
                                    (customer.username && String(customer.username).trim());
                        
                        if (pppUser) {
                            logger.info(`[BILLING] Auto-syncing ${pppUser} to isolir group in RADIUS...`);
                            const { suspendUserRadius } = require('./mikrotik');
                            
                            const suspendResult = await suspendUserRadius(pppUser);
                            if (suspendResult && suspendResult.success) {
                                logger.info(
                                    `[BILLING] ✅ ${pppUser} isolir (kicked ${suspendResult.disconnected || 0} sesi)`
                                );
                            } else {
                                logger.error(`[BILLING] ❌ Failed to move ${pppUser} to isolir: ${suspendResult?.message || 'Unknown error'}`);
                            }
                        }
                    } else {
                        await serviceSuspension.suspendCustomerService(
                            { ...customer, status: 'suspended' },
                            `Status ${from} → suspended`,
                            { skipBillingStatus: true }
                        );
                    }
                } else if (to === 'active' && isSuspended(from)) {
                    const { getUserAuthModeAsync } = require('./mikrotik');
                    const authMode = await getUserAuthModeAsync();
                    
                    if (authMode === 'radius') {
                        const pppUser = (customer.pppoe_username && String(customer.pppoe_username).trim()) || 
                                    (customer.username && String(customer.username).trim());
                        
                        if (pppUser) {
                            logger.info(`[BILLING] Auto-restoring ${pppUser} from isolir group in RADIUS...`);
                            const { unsuspendUserRadius } = require('./mikrotik');
                            
                            const restoreResult = await unsuspendUserRadius(pppUser, customer);
                            if (restoreResult && restoreResult.success) {
                                logger.info(
                                    `[BILLING] ✅ ${pppUser} restored ke ${restoreResult.previousGroup || 'paket'} (kicked ${restoreResult.disconnected || 0} sesi)`
                                );
                            } else {
                                logger.error(`[BILLING] ❌ Failed to restore ${pppUser} from isolir: ${restoreResult?.message || 'Unknown error'}`);
                            }
                        }
                    } else {
                        await serviceSuspension.restoreCustomerService(
                            { ...customer, status: 'active' },
                            'Status suspended → active'
                        );
                    }
                }
            } catch (syncError) {
                logger.error(`[BILLING] Error auto-syncing status to RADIUS: ${syncError.message}`);
                // Jangan throw error, karena update status sudah berhasil
            }
        }

        async setSuspendReasonById(id, suspendReason) {
            return new Promise(async (resolve, reject) => {
                try {
                    await masterRecordGuard.assertCustomerWritable(this.db, id);
                } catch (guardErr) {
                    return reject(guardErr);
                }
                this.db.run(
                    `UPDATE customers SET suspend_reason = ? WHERE id = ?`,
                    [suspendReason || null, id],
                    (err) => (err ? reject(err) : resolve())
                );
            });
        }

        async setCustomerStatusById(id, status, options = {}) {
            const billingSelf = this;
            return new Promise(async (resolve, reject) => {
                try {
                    const existing = await billingSelf.getCustomerById(id);
                    if (!existing) return reject(new Error('Customer not found'));
                    if (!options.allowMasterSync) {
                        try {
                            await masterRecordGuard.assertCustomerWritable(this.db, id, options);
                        } catch (guardErr) {
                            return reject(guardErr);
                        }
                    }
                    const oldStatus = existing.status;
                    const { normalizeCustomerStatusForWrite } = require('./customerStatus');
                    const nextStatus = normalizeCustomerStatusForWrite(status, oldStatus || 'active');
                    const skipRadiusSync = Boolean(options && (options.skipRadiusSync || options.skipExternalSync))
                        || masterRecordGuard.isCurrentTenantMaster()
                        || masterRecordGuard.isDummyOrigin(existing)
                        || masterRecordGuard.isCopiedOrigin(existing);
                    const st = String(nextStatus || '').toLowerCase();
                    const clearSuspendReason = st === 'active' || st === 'inactive' || st === 'register';
                    const sql = clearSuspendReason
                        ? `UPDATE customers SET status = ?, suspend_reason = NULL WHERE id = ?`
                        : `UPDATE customers SET status = ? WHERE id = ?`;
                    const params = clearSuspendReason ? [nextStatus, id] : [nextStatus, id];
                    billingSelf.db.run(sql, params, async (err) => {
                        if (err) return reject(err);
                        try {
                            logger.info(`[BILLING] setCustomerStatusById: id=${id}, username=${existing.username}, from=${oldStatus} -> to=${nextStatus}`);
                            
                            // Auto-sync hanya untuk perubahan status langsung dari billing.
                            // Orchestrator isolir/restore memakai skipRadiusSync agar aksi jaringan tidak dobel.
                            if (!skipRadiusSync) {
                                await billingSelf._autoSyncStatusToRadius(existing, oldStatus, nextStatus);
                            }
                            // Static IP: sync allow/block pool ke MikroTik saat status berubah
                            if (String(oldStatus || '') !== String(nextStatus || '')) {
                                setImmediate(() => {
                                    try {
                                        const { syncPoolAfterCustomerChange } = require('./staticIpPoolSync');
                                        syncPoolAfterCustomerChange({ ...existing, status: nextStatus }).catch((e) => {
                                            logger.warn(`[BILLING] static pool sync after status: ${e.message}`);
                                        });
                                    } catch (_) {}
                                });
                            }
                        } catch (_) {}
                        const oldSt = String(oldStatus || '').toLowerCase();
                        const nowIsolir = st === 'suspended' || st === 'isolir';
                        const wasIsolir = oldSt === 'suspended' || oldSt === 'isolir';
                        if (nowIsolir && !wasIsolir) {
                            setImmediate(() => {
                                try {
                                    const cfn = require('./collectorFieldNotifications');
                                    cfn.notifyCustomerIsolir(Number(id), existing.name || '');
                                    // Tidak ada notif tagih untuk pelanggan Isolir.
                                    cfn.clearTagihNotificationsForCustomer(Number(id)).catch(() => {});
                                } catch (_) {}
                            });
                            if (!(options && options.skipIsolirLedger)) {
                                setImmediate(() => {
                                    try {
                                        const ledger = require('./collectorIsolirLedger');
                                        const tenantId =
                                            existing.tenant_id != null
                                                ? Number(existing.tenant_id)
                                                : null;
                                        if (tenantId) {
                                            ledger
                                                .recordIsolir(billingSelf, Number(id), tenantId, {
                                                    by: options && options.isolirBy
                                                        ? String(options.isolirBy)
                                                        : 'system',
                                                    reason:
                                                        options && options.isolirReason
                                                            ? String(options.isolirReason)
                                                            : 'Status isolir'
                                                })
                                                .catch((e) => {
                                                    logger.warn(
                                                        `[BILLING] isolir ledger: ${e && e.message}`
                                                    );
                                                });
                                        }
                                    } catch (_) {}
                                });
                            }
                        }
                        // Nonaktif: kosongkan tagihan (batalkan unpaid) — tidak ada tagihan sama sekali.
                        const nowInactive = st === 'inactive' || st === 'nonaktif';
                        const wasInactive = oldSt === 'inactive' || oldSt === 'nonaktif';
                        if (nowInactive && !wasInactive && !(options && options.skipClearInvoices)) {
                            try {
                                await billingSelf.cancelUnpaidInvoicesForCustomer(
                                    Number(id),
                                    'Nonaktif — tagihan dibatalkan otomatis'
                                );
                            } catch (invErr) {
                                logger.warn(
                                    `[BILLING] clear invoices on inactive #${id}: ${invErr && invErr.message}`
                                );
                            }
                            setImmediate(() => {
                                try {
                                    const cfn = require('./collectorFieldNotifications');
                                    // Tidak ada notif tagih untuk pelanggan Nonaktif.
                                    cfn.clearTagihNotificationsForCustomer(Number(id)).catch(() => {});
                                } catch (_) {}
                            });
                        }
                        resolve({ id, status: nextStatus });
                    });
                } catch (e) {
                    reject(e);
                }
            });
        }

        initDatabase() {
            // Pastikan direktori data ada
            const dataDir = path.dirname(this.dbPath);
            if (!fs.existsSync(dataDir)) {
                fs.mkdirSync(dataDir, { recursive: true });
            }

            // Inisialisasi database secara synchronous
            try {
                this.db = new sqlite3.Database(this.dbPath);
                // Tunggu lock writer lain (master-copy / OLT / static-ip) alih-alih langsung SQLITE_BUSY
                try {
                    this.db.configure('busyTimeout', 30000);
                } catch (_) { /* older sqlite3 */ }
                console.log('Billing database connected');
                
                // Enable foreign key constraints and performance PRAGMAs
                this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 30000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -20000; PRAGMA temp_store = MEMORY;", (err) => {
                    if (err) {
                        console.error('Error enabling PRAGMA optimizations:', err);
                    } else {
                        console.log('✅ Database optimizations enabled (WAL, busy_timeout, memory temp_store, cache_size)');
                    }
                });
                
                this.createTables();
            } catch (err) {
                console.error('Error opening billing database:', err);
                throw err;
            }
        }

        async updateCustomerById(id, customerData) {
            return new Promise(async (resolve, reject) => {
                const { name, username, pppoe_username, email, address, area, area_id, latitude, longitude, package_id, odp_id, pppoe_profile, status, auto_suspension, billing_day, renewal_type, fix_date, cable_type, cable_length, port_number, cable_status, cable_notes } = customerData;
                try {
                    const oldCustomer = await this.getCustomerById(id);
                    if (!oldCustomer) return reject(new Error('Customer not found'));
                    await masterRecordGuard.assertCustomerWritable(this.db, id);

                    const normBillingDay = Math.min(Math.max(parseInt(billing_day !== undefined ? billing_day : (oldCustomer?.billing_day ?? 15), 10) || 15, 1), 28);
                    
                    // Normalisasi renewal_type dan fix_date
                    const normRenewalType = renewal_type || oldCustomer.renewal_type || 'renewal';
                    const normFixDate = renewal_type === 'fix_date' ? 
                        (fix_date !== undefined ? Math.min(Math.max(parseInt(fix_date, 10) || 15, 1), 28) : (oldCustomer.fix_date || 15)) : 
                        null;

                    const { normalizeCustomerStatusForWrite } = require('./customerStatus');
                    const nextStatus = status !== undefined && status !== null && String(status).trim() !== ''
                        ? normalizeCustomerStatusForWrite(status, oldCustomer.status || 'active')
                        : normalizeCustomerStatusForWrite(oldCustomer.status, 'active');
                    const sql = `UPDATE customers SET name = ?, username = ?, pppoe_username = ?, email = ?, address = ?, area = ?, area_id = ?, latitude = ?, longitude = ?, package_id = ?, odp_id = ?, pppoe_profile = ?, status = ?, auto_suspension = ?, billing_day = ?, renewal_type = ?, fix_date = ?, cable_type = ?, cable_length = ?, port_number = ?, cable_status = ?, cable_notes = ? WHERE id = ?`;
                    this.db.run(sql, [
                        name ?? oldCustomer.name,
                        username ?? oldCustomer.username,
                        pppoe_username ?? oldCustomer.pppoe_username,
                        email ?? oldCustomer.email,
                        address ?? oldCustomer.address,
                        area !== undefined ? area : oldCustomer.area,
                        customerData.area_id !== undefined ? customerData.area_id : oldCustomer.area_id,
                        latitude !== undefined ? parseFloat(latitude) : oldCustomer.latitude,
                        longitude !== undefined ? parseFloat(longitude) : oldCustomer.longitude,
                        package_id ?? oldCustomer.package_id,
                        odp_id !== undefined ? odp_id : oldCustomer.odp_id,
                        pppoe_profile ?? oldCustomer.pppoe_profile,
                        nextStatus,
                        auto_suspension !== undefined ? auto_suspension : oldCustomer.auto_suspension,
                        normBillingDay,
                        normRenewalType,
                        normFixDate,
                        cable_type !== undefined ? cable_type : oldCustomer.cable_type,
                        cable_length !== undefined ? cable_length : oldCustomer.cable_length,
                        port_number !== undefined ? port_number : oldCustomer.port_number,
                        cable_status !== undefined ? cable_status : oldCustomer.cable_status,
                        cable_notes !== undefined ? cable_notes : oldCustomer.cable_notes,
                        id
                    ], async (err) => {
                        if (err) {
                            reject(err);
                        } else {
                            // PENTING: Auto-sync ke RADIUS jika status berubah menjadi 'suspended' atau 'active'
                            const newStatus = nextStatus;
                            const oldStatus = oldCustomer.status;
                            if (newStatus !== oldStatus) {
                                // Buat customer object dengan data terbaru untuk sync
                                const updatedCustomer = {
                                    ...oldCustomer,
                                    ...customerData,
                                    id,
                                    status: newStatus
                                };
                                await this._autoSyncStatusToRadius(updatedCustomer, oldStatus, newStatus);
                                setImmediate(() => {
                                    try {
                                        const { syncPoolAfterCustomerChange } = require('./staticIpPoolSync');
                                        syncPoolAfterCustomerChange(updatedCustomer).catch((e) => {
                                            logger.warn(`[BILLING] static pool sync after updateCustomer: ${e.message}`);
                                        });
                                    } catch (_) {}
                                });
                                const nst = String(newStatus || '').toLowerCase();
                                const ost = String(oldStatus || '').toLowerCase();
                                const nowIsolir = nst === 'suspended' || nst === 'isolir';
                                const wasIsolir = ost === 'suspended' || ost === 'isolir';
                                if (nowIsolir && !wasIsolir) {
                                    setImmediate(() => {
                                        try {
                                            const cfn = require('./collectorFieldNotifications');
                                            const nm =
                                                (name !== undefined ? name : oldCustomer.name) || '';
                                            cfn.notifyCustomerIsolir(Number(id), nm);
                                        } catch (_) {}
                                    });
                                }
                            }
                            
                            // Sinkronisasi cable routes jika ada data ODP atau cable
                            if (odp_id !== undefined || cable_type !== undefined) {
                                console.log(`🔧 Updating cable route for customer ${oldCustomer.username}, odp_id: ${odp_id}, cable_type: ${cable_type}`);
                                try {
                                    const db = this.db;
                                    const customerId = id;
                                    
                                    // Cek apakah sudah ada cable route untuk customer ini
                                    const existingRoute = await new Promise((resolve, reject) => {
                                        db.get('SELECT * FROM cable_routes WHERE customer_id = ?', [customerId], (err, row) => {
                                            if (err) reject(err);
                                            else resolve(row);
                                        });
                                    });
                                    
                                    if (existingRoute) {
                                        // Update cable route yang ada
                                        console.log(`📝 Found existing cable route for customer ${oldCustomer.username}, updating...`);
                                        console.log(`🔧 ODP: ${odp_id !== undefined ? odp_id : existingRoute.odp_id}, Port: ${port_number !== undefined ? port_number : existingRoute.port_number}`);
                                        const updateSql = `
                                            UPDATE cable_routes 
                                            SET odp_id = ?, cable_type = ?, cable_length = ?, port_number = ?, status = ?, notes = ?, updated_at = datetime('now','localtime')
                                            WHERE customer_id = ?
                                        `;
                                        
                                        db.run(updateSql, [
                                            odp_id !== undefined ? odp_id : existingRoute.odp_id,
                                            cable_type !== undefined ? cable_type : existingRoute.cable_type,
                                            cable_length !== undefined ? cable_length : existingRoute.cable_length,
                                            port_number !== undefined ? port_number : existingRoute.port_number,
                                            cable_status !== undefined ? cable_status : existingRoute.status,
                                            cable_notes !== undefined ? cable_notes : existingRoute.notes,
                                            customerId
                                        ], function(err) {
                                            if (err) {
                                                console.error(`❌ Error updating cable route for customer ${oldCustomer.username}:`, err.message);
                                            } else {
                                                console.log(`✅ Successfully updated cable route for customer ${oldCustomer.username}`);
                                            }
                                        });
                                    } else if (odp_id) {
                                        // Buat cable route baru jika belum ada
                                        console.log(`📝 Creating new cable route for customer ${oldCustomer.username}...`);
                                        const cableRouteSql = `
                                            INSERT INTO cable_routes (customer_id, odp_id, cable_type, cable_length, port_number, status, notes)
                                            VALUES (?, ?, ?, ?, ?, ?, ?)
                                        `;
                                        
                                        db.run(cableRouteSql, [
                                            customerId,
                                            odp_id,
                                            cable_type || 'Fiber Optic',
                                            cable_length || 0,
                                            port_number || 1,
                                            cable_status || 'connected',
                                            cable_notes || `Auto-created for customer ${oldCustomer.name}`
                                        ], function(err) {
                                            if (err) {
                                                console.error(`❌ Error creating cable route for customer ${oldCustomer.username}:`, err.message);
                                            } else {
                                                console.log(`✅ Successfully created cable route for customer ${oldCustomer.username}`);
                                            }
                                        });
                                    }
                                } catch (cableError) {
                                    console.error(`❌ Error handling cable route for customer ${oldCustomer.username}:`, cableError.message);
                                    // Jangan reject, karena customer sudah berhasil diupdate di billing
                                }
                            }
                            
                            resolve({ username: oldCustomer.username, id, ...customerData });
                        }
                    });
                } catch (error) {
                    reject(error);
                }
            });
        }

        // Update customer coordinates untuk mapping
        async updateCustomerCoordinates(id, coordinates) {
            return new Promise((resolve, reject) => {
                const { latitude, longitude } = coordinates;
                
                if (latitude === undefined || longitude === undefined) {
                    return reject(new Error('Latitude dan longitude wajib diisi'));
                }

                const sql = `UPDATE customers SET latitude = ?, longitude = ? WHERE id = ?`;
                this.db.run(sql, [latitude, longitude, id], function(err) {
                    if (err) {
                        reject(err);
                    } else {
                        resolve({ id, latitude, longitude, changes: this.changes });
                    }
                });
            });
        }

        // Get customer by serial number (untuk mapping device)
        async getCustomerBySerialNumber(serialNumber) {
            return new Promise((resolve, reject) => {
                const sql = `SELECT * FROM customers WHERE serial_number = ?`;
                this.db.get(sql, [serialNumber], (err, row) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(row || null);
                    }
                });
            });
        }

        // Get customer by PPPoE username (untuk mapping device)
        async getCustomerByPPPoE(pppoeUsername) {
            const _t = this._tenantWhere();
            return new Promise((resolve, reject) => {
                const sql = `SELECT * FROM customers WHERE pppoe_username = ?${_t.sql}`;
                this.db.get(sql, [pppoeUsername, ..._t.params], (err, row) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(row || null);
                    }
                });
            });
        }

        createTables() {
            const tables = [
                // Tabel paket internet
                `CREATE TABLE IF NOT EXISTS packages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    speed TEXT NOT NULL,
                    price DECIMAL(10,2) NOT NULL,
                    tax_rate DECIMAL(5,2) DEFAULT 11.00,
                    description TEXT,
                    pppoe_profile TEXT DEFAULT 'default',
                    router_id INTEGER,
                    upload_limit TEXT,
                    download_limit TEXT,
                    burst_limit_upload TEXT,
                    burst_limit_download TEXT,
                    burst_threshold TEXT,
                    burst_time TEXT,
                    is_active BOOLEAN DEFAULT 1,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (router_id) REFERENCES routers(id)
                )`,

                // Tabel pelanggan
                `CREATE TABLE IF NOT EXISTS customers (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT UNIQUE NOT NULL,
                    name TEXT NOT NULL,
                    phone TEXT UNIQUE NOT NULL,
                    pppoe_username TEXT,
                    email TEXT,
                    address TEXT,
                    latitude DECIMAL(10,8),
                    longitude DECIMAL(11,8),
                    package_id INTEGER,
                    pppoe_profile TEXT,
                    status TEXT DEFAULT 'active',
                    join_date DATETIME DEFAULT (datetime('now','localtime')),
                    -- Cable connection fields
                    cable_type TEXT,
                    cable_length INTEGER,
                    port_number INTEGER,
                    cable_status TEXT DEFAULT 'connected',
                    cable_notes TEXT,
                    static_ip TEXT,
                    assigned_ip TEXT,
                    mac_address TEXT,
                    ktp_photo_path TEXT,
                    house_photo_path TEXT,
                    area TEXT,
                    FOREIGN KEY (package_id) REFERENCES packages (id)
                )`,

                // Tabel routers (NAS) untuk RADIUS mapping
                `CREATE TABLE IF NOT EXISTS routers (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    nas_ip TEXT NOT NULL,
                    nas_identifier TEXT,
                    secret TEXT,
                    UNIQUE(nas_ip)
                )`,

                // Tabel Paket Member (mirip dengan packages untuk PPPoE)
                `CREATE TABLE IF NOT EXISTS member_packages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    speed TEXT NOT NULL,
                    price DECIMAL(10,2) NOT NULL,
                    tax_rate DECIMAL(5,2) DEFAULT 11.00,
                    description TEXT,
                    hotspot_profile TEXT DEFAULT 'default',
                    upload_limit TEXT,
                    download_limit TEXT,
                    burst_limit_upload TEXT,
                    burst_limit_download TEXT,
                    burst_threshold TEXT,
                    burst_time TEXT,
                    is_active BOOLEAN DEFAULT 1,
                    created_at DATETIME DEFAULT (datetime('now','localtime'))
                )`,

                // Tabel Members (mirip dengan customers untuk PPPoE, tapi menggunakan Hotspot)
                `CREATE TABLE IF NOT EXISTS members (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT UNIQUE NOT NULL,
                    name TEXT NOT NULL,
                    phone TEXT UNIQUE NOT NULL,
                    hotspot_username TEXT,
                    email TEXT,
                    address TEXT,
                    latitude DECIMAL(10,8),
                    longitude DECIMAL(11,8),
                    package_id INTEGER,
                    hotspot_profile TEXT,
                    status TEXT DEFAULT 'active',
                    join_date DATETIME DEFAULT (datetime('now','localtime')),
                    server_hotspot TEXT,
                    auto_suspension BOOLEAN DEFAULT 1,
                    billing_day INTEGER DEFAULT 15,
                    renewal_type TEXT DEFAULT 'renewal',
                    fix_date INTEGER,
                    area TEXT,
                    ktp_photo_path TEXT,
                    house_photo_path TEXT,
                    password TEXT,
                    FOREIGN KEY (package_id) REFERENCES member_packages (id)
                )`,

                // Mapping customer ke router (tanpa ubah skema customers)
                `CREATE TABLE IF NOT EXISTS customer_router_map (
                    customer_id INTEGER NOT NULL,
                    router_id INTEGER NOT NULL,
                    PRIMARY KEY (customer_id),
                    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
                    FOREIGN KEY (router_id) REFERENCES routers(id) ON DELETE CASCADE
                )`,

                // Tabel Assignment Collector (Lama - Masih dipertahankan sebagai fallback/manual)
                `CREATE TABLE IF NOT EXISTS collector_assignments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collector_id INTEGER NOT NULL,
                    customer_id INTEGER NULL,
                    member_id INTEGER NULL,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    UNIQUE(collector_id, customer_id),
                    UNIQUE(collector_id, member_id),
                    FOREIGN KEY (collector_id) REFERENCES collectors(id) ON DELETE CASCADE,
                    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
                    FOREIGN KEY (member_id) REFERENCES members(id) ON DELETE CASCADE,
                    CHECK ((customer_id IS NOT NULL) OR (member_id IS NOT NULL))
                )`,

                // Tabel Mapping Area ke Collector (Baru)
                `CREATE TABLE IF NOT EXISTS collector_areas (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collector_id INTEGER NOT NULL,
                    area TEXT NOT NULL,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    UNIQUE(collector_id, area),
                    FOREIGN KEY (collector_id) REFERENCES collectors(id) ON DELETE CASCADE
                )`,

                // Tabel tagihan
                `CREATE TABLE IF NOT EXISTS invoices (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    customer_id INTEGER NULL,
                    member_id INTEGER NULL,
                    package_id INTEGER NOT NULL,
                    invoice_number TEXT UNIQUE NOT NULL,
                    amount DECIMAL(10,2) NOT NULL,
                    due_date DATE NOT NULL,
                    status TEXT DEFAULT 'unpaid',
                    payment_date DATETIME,
                    payment_method TEXT,
                    payment_gateway TEXT,
                    payment_token TEXT,
                    payment_url TEXT,
                    payment_status TEXT DEFAULT 'pending',
                    notes TEXT,
                    description TEXT,
                    invoice_type TEXT DEFAULT 'monthly',
                    package_name TEXT,
                    base_amount DECIMAL(10,2),
                    tax_rate DECIMAL(5,2),
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (customer_id) REFERENCES customers (id),
                    FOREIGN KEY (member_id) REFERENCES members (id),
                    FOREIGN KEY (package_id) REFERENCES packages (id),
                    CHECK ((customer_id IS NOT NULL) OR (member_id IS NOT NULL))
                )`,

                // Tabel pembayaran
                `CREATE TABLE IF NOT EXISTS payments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    invoice_id INTEGER NOT NULL,
                    amount DECIMAL(10,2) NOT NULL,
                    payment_date DATETIME DEFAULT (datetime('now','localtime')),
                    payment_method TEXT NOT NULL,
                    reference_number TEXT,
                    notes TEXT,
                    FOREIGN KEY (invoice_id) REFERENCES invoices (id)
                )`,

                // Tabel transaksi payment gateway
                `CREATE TABLE IF NOT EXISTS payment_gateway_transactions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    invoice_id INTEGER NOT NULL,
                    gateway TEXT NOT NULL,
                    order_id TEXT NOT NULL,
                    payment_url TEXT,
                    token TEXT,
                    amount DECIMAL(10,2) NOT NULL,
                    status TEXT DEFAULT 'pending',
                    payment_type TEXT,
                    fraud_status TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (invoice_id) REFERENCES invoices (id)
                )`,

                // Tabel expenses untuk pengeluaran
                `CREATE TABLE IF NOT EXISTS expenses (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    description TEXT NOT NULL,
                    amount REAL NOT NULL,
                    category TEXT NOT NULL,
                    account_expenses TEXT,
                    expense_date DATE NOT NULL,
                    payment_method TEXT,
                    notes TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime'))
                )`,

                // Tabel income (pemasukan)
                `CREATE TABLE IF NOT EXISTS income (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    description TEXT NOT NULL,
                    amount REAL NOT NULL,
                    category TEXT NOT NULL,
                    income_date DATE NOT NULL,
                    payment_method TEXT,
                    notes TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime'))
                )`,

                // Tabel kategori keuangan (pemasukan dan pengeluaran dinamis)
                `CREATE TABLE IF NOT EXISTS finance_categories (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    type TEXT NOT NULL, -- 'income' atau 'expense'
                    name TEXT NOT NULL,
                    subcategories TEXT, -- JSON array of strings for expense account_expenses
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime'))
                )`,

                // Tabel Goods Invoices (Invoice Barang)
                `CREATE TABLE IF NOT EXISTS goods_invoices (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    invoice_number TEXT UNIQUE NOT NULL,
                    customer_name TEXT NOT NULL,
                    customer_phone TEXT,
                    customer_address TEXT,
                    subtotal DECIMAL(15,2) NOT NULL DEFAULT 0,
                    tax_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
                    total_amount DECIMAL(15,2) NOT NULL,
                    status TEXT DEFAULT 'unpaid',
                    payment_method TEXT,
                    payment_date DATETIME,
                    notes TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime'))
                )`,

                // Tabel Goods Invoice Items (Item Barang)
                `CREATE TABLE IF NOT EXISTS goods_invoice_items (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    invoice_id INTEGER NOT NULL,
                    item_name TEXT NOT NULL,
                    quantity INTEGER NOT NULL DEFAULT 1,
                    unit_price DECIMAL(15,2) NOT NULL,
                    total_price DECIMAL(15,2) NOT NULL,
                    FOREIGN KEY (invoice_id) REFERENCES goods_invoices(id) ON DELETE CASCADE
                )`,

                // Tabel voucher_revenue
                `CREATE TABLE IF NOT EXISTS voucher_revenue (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT NOT NULL UNIQUE,
                    price DECIMAL(10,2) NOT NULL DEFAULT 0,
                    profile TEXT,
                    status TEXT DEFAULT 'unpaid' CHECK(status IN ('unpaid', 'paid')),
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    used_at DATETIME,
                    usage_count INTEGER DEFAULT 0,
                    notes TEXT
                )`,

                // Tabel ODP (Optical Distribution Point)
                `CREATE TABLE IF NOT EXISTS odps (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name VARCHAR(100) NOT NULL UNIQUE,
                    code VARCHAR(50) NOT NULL UNIQUE,
                    latitude DECIMAL(10,8) NOT NULL,
                    longitude DECIMAL(11,8) NOT NULL,
                    address TEXT,
                    capacity INTEGER DEFAULT 64,
                    used_ports INTEGER DEFAULT 0,
                    status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'inactive')),
                    installation_date DATE,
                    notes TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime'))
                )`,

                // Tabel Cable Routes (Jalur Kabel dari ODP ke Pelanggan)
                `CREATE TABLE IF NOT EXISTS cable_routes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    customer_id INTEGER NOT NULL,
                    odp_id INTEGER NOT NULL,
                    cable_length DECIMAL(8,2),
                    cable_type VARCHAR(50) DEFAULT 'Fiber Optic',
                    installation_date DATE,
                    status VARCHAR(20) DEFAULT 'connected' CHECK (status IN ('connected', 'disconnected', 'maintenance', 'damaged')),
                    port_number INTEGER,
                    notes TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE,
                    FOREIGN KEY (odp_id) REFERENCES odps(id) ON DELETE CASCADE
                )`,

                // Tabel Network Segments (Segmen Jaringan)
                `CREATE TABLE IF NOT EXISTS network_segments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name VARCHAR(100) NOT NULL,
                    start_odp_id INTEGER NOT NULL,
                    end_odp_id INTEGER,
                    segment_type VARCHAR(50) DEFAULT 'Backbone' CHECK (segment_type IN ('Backbone', 'Distribution', 'Access')),
                    cable_length DECIMAL(10,2),
                    status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'damaged', 'inactive')),
                    installation_date DATE,
                    notes TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (start_odp_id) REFERENCES odps(id) ON DELETE CASCADE,
                    FOREIGN KEY (end_odp_id) REFERENCES odps(id) ON DELETE CASCADE
                )`,
                
                // Tabel ODP Connections (Backbone Network)
                `CREATE TABLE IF NOT EXISTS odp_connections (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    from_odp_id INTEGER NOT NULL,
                    to_odp_id INTEGER NOT NULL,
                    connection_type VARCHAR(50) DEFAULT 'fiber' CHECK (connection_type IN ('fiber', 'copper', 'wireless', 'microwave')),
                    cable_length DECIMAL(8,2),
                    cable_capacity VARCHAR(20) DEFAULT '1G' CHECK (cable_capacity IN ('100M', '1G', '10G', '100G')),
                    status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'maintenance', 'inactive', 'damaged')),
                    installation_date DATE,
                    notes TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (from_odp_id) REFERENCES odps(id) ON DELETE CASCADE,
                    FOREIGN KEY (to_odp_id) REFERENCES odps(id) ON DELETE CASCADE,
                    UNIQUE(from_odp_id, to_odp_id)
                )`,

                // Tabel Cable Maintenance Log
                `CREATE TABLE IF NOT EXISTS cable_maintenance_logs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    cable_route_id INTEGER,
                    network_segment_id INTEGER,
                    maintenance_type VARCHAR(50) NOT NULL CHECK (maintenance_type IN ('repair', 'replacement', 'inspection', 'upgrade')),
                    description TEXT NOT NULL,
                    performed_by INTEGER,
                    maintenance_date DATE NOT NULL,
                    duration_hours DECIMAL(4,2),
                    cost DECIMAL(12,2),
                    notes TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (cable_route_id) REFERENCES cable_routes(id) ON DELETE CASCADE,
                    FOREIGN KEY (network_segment_id) REFERENCES network_segments(id) ON DELETE CASCADE
                )`,

                // Pesan/broadcast admin → portal pelanggan (daftar di dashboard & gabung notifikasi)
                `CREATE TABLE IF NOT EXISTS customer_portal_broadcasts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    title TEXT NOT NULL,
                    body TEXT NOT NULL,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    is_active INTEGER DEFAULT 1
                )`,

                `CREATE TABLE IF NOT EXISTS customer_portal_package_requests (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    customer_id INTEGER NOT NULL,
                    customer_username TEXT,
                    customer_name TEXT,
                    customer_phone TEXT,
                    current_package_name TEXT,
                    current_speed TEXT,
                    target_package_name TEXT NOT NULL,
                    target_speed TEXT,
                    target_price_rupiah INTEGER,
                    note TEXT,
                    status TEXT DEFAULT 'pending',
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (customer_id) REFERENCES customers(id)
                )`
            ];

            // Create tables sequentially to ensure proper order
            this.createTablesSequentially(tables);

            // Tambahkan kolom payment_status jika belum ada
            this.db.run("ALTER TABLE invoices ADD COLUMN payment_status TEXT DEFAULT 'pending'", (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.error('Error adding payment_status column:', err);
                }
            });

            // Tambahkan kolom pppoe_profile ke packages jika belum ada
            this.db.run("ALTER TABLE packages ADD COLUMN pppoe_profile TEXT DEFAULT 'default'", (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.error('Error adding pppoe_profile column to packages:', err);
                } else if (!err) {
                    console.log('Added pppoe_profile column to packages table');
                }
            });

            // Tambahkan kolom pppoe_profile ke customers jika belum ada
            this.db.run("ALTER TABLE customers ADD COLUMN pppoe_profile TEXT", (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.error('Error adding pppoe_profile column to customers:', err);
                } else if (!err) {
                    console.log('Added pppoe_profile column to customers table');
                }
            });

            // Tambahkan kolom cable connection ke customers jika belum ada
            this.addCableFieldsToCustomers();

            // Tambahkan kolom auto_suspension ke customers jika belum ada
            this.db.run("ALTER TABLE customers ADD COLUMN auto_suspension BOOLEAN DEFAULT 1", (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.error('Error adding auto_suspension column:', err);
                } else if (!err) {
                    console.log('Added auto_suspension column to customers table');
                }
            });

            // Alasan isolir: overdue (telat bayar) vs manual — mengontrol auto-restore
            this.db.run("ALTER TABLE customers ADD COLUMN suspend_reason TEXT", (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.error('Error adding suspend_reason column:', err);
                } else if (!err) {
                    console.log('Added suspend_reason column to customers table');
                }
                // Backfill sekali: pelanggan isolir tanpa tagihan overdue → manual
                this.db.run(
                    `UPDATE customers SET suspend_reason = 'manual'
                     WHERE status IN ('suspended', 'isolir')
                     AND (suspend_reason IS NULL OR suspend_reason = '')
                     AND id NOT IN (
                         SELECT customer_id FROM invoices
                         WHERE status = 'unpaid' AND date(due_date) < date('now','localtime')
                     )`,
                    (uErr) => {
                        if (uErr) {
                            console.warn('Backfill suspend_reason (manual) skipped:', uErr.message);
                        }
                        this.db.run(
                            `UPDATE customers SET suspend_reason = 'overdue'
                             WHERE status IN ('suspended', 'isolir')
                             AND (suspend_reason IS NULL OR suspend_reason = '')`,
                            (u2Err) => {
                                if (u2Err) {
                                    console.warn('Backfill suspend_reason (overdue) skipped:', u2Err.message);
                                }
                            }
                        );
                    }
                );
            });

            // Tambahkan kolom billing_day ke customers jika belum ada
            this.db.run("ALTER TABLE customers ADD COLUMN billing_day INTEGER DEFAULT 15", (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.error('Error adding billing_day column:', err);
                } else if (!err) {
                    console.log('Added billing_day column to customers table');
                }
            });

            // Tanggal auto isolir per pelanggan (null = pakai pengaturan global auto_suspension_day)
            this.db.run("ALTER TABLE customers ADD COLUMN auto_suspension_day INTEGER", (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.error('Error adding auto_suspension_day column:', err);
                } else if (!err) {
                    console.log('Added auto_suspension_day column to customers table');
                }
            });

            this.db.run("ALTER TABLE customers ADD COLUMN master_origin TEXT", () => {});
            this.db.run("ALTER TABLE customers ADD COLUMN source_tenant_id INTEGER", () => {});
            this.db.run("ALTER TABLE customers ADD COLUMN source_customer_id INTEGER", () => {});
            this.db.run("ALTER TABLE customers ADD COLUMN source_tenant_name TEXT", () => {});
            this.db.run("ALTER TABLE invoices ADD COLUMN source_invoice_id INTEGER", () => {});
            this.db.run("ALTER TABLE invoices ADD COLUMN source_missing INTEGER NOT NULL DEFAULT 0", () => {});
            this.db.run("ALTER TABLE payments ADD COLUMN source_payment_id INTEGER", () => {});

        // Tambahkan kolom tax_rate ke packages jika belum ada
        this.db.run("ALTER TABLE packages ADD COLUMN tax_rate DECIMAL(5,2) DEFAULT 11.00", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding tax_rate column to packages:', err);
            } else if (!err) {
                console.log('Added tax_rate column to packages table');
            }
        });

        // Tambahkan kolom latitude dan longitude ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN latitude DECIMAL(10,8)", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding latitude column to customers:', err);
            } else if (!err) {
                console.log('Added latitude column to customers table');
            }
        });
        this.db.run("ALTER TABLE customers ADD COLUMN longitude DECIMAL(11,8)", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding longitude column to customers:', err);
            } else if (!err) {
                console.log('Added longitude column to customers table');
            }
        });

        // Tambahkan kolom odp_id ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN odp_id INTEGER", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding odp_id column to customers:', err);
            } else if (!err) {
                console.log('Added odp_id column to customers table');
            }
        });

        // Tambahkan kolom parent_odp_id ke odps jika belum ada
        this.db.run("ALTER TABLE odps ADD COLUMN parent_odp_id INTEGER", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding parent_odp_id column to odps:', err);
            } else if (!err) {
                console.log('Added parent_odp_id column to odps table');
            }
        });

        // Update existing customers to have username if null (for backward compatibility)
        this.db.run("UPDATE customers SET username = 'cust_' || substr(phone, -4, 4) || '_' || strftime('%s','now') WHERE username IS NULL OR username = ''", (err) => {
            if (err) {
                console.error('Error updating null usernames:', err);
            } else {
                console.log('Updated null usernames for existing customers');
            }
        });
    }

    addCableFieldsToCustomers() {
        // Add cable connection fields to customers table
        const cableFields = [
            { name: 'cable_type', type: 'TEXT' },
            { name: 'cable_length', type: 'INTEGER' },
            { name: 'port_number', type: 'INTEGER' },
            { name: 'cable_status', type: 'TEXT DEFAULT "connected"' },
            { name: 'cable_notes', type: 'TEXT' },
            { name: 'static_ip', type: 'TEXT' },
            { name: 'assigned_ip', type: 'TEXT' },
            { name: 'mac_address', type: 'TEXT' },
            { name: 'ktp_photo_path', type: 'TEXT' },
            { name: 'house_photo_path', type: 'TEXT' }
        ];

        cableFields.forEach(field => {
            this.db.run(`ALTER TABLE customers ADD COLUMN ${field.name} ${field.type}`, (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.error(`Error adding ${field.name} column:`, err);
                } else if (!err) {
                    console.log(`Added ${field.name} column to customers table`);
                }
            });
        });
    }

    createTablesSequentially(tables) {
        let currentIndex = 0;
        
        const createNextTable = () => {
            if (currentIndex >= tables.length) {
                // All tables created, now add columns and create indexes/triggers
                this.addColumnsAndCreateIndexes();
                return;
            }
            
            const tableSQL = tables[currentIndex];
            this.db.run(tableSQL, (err) => {
                if (err) {
                    console.error('Error creating table:', err);
                }
                currentIndex++;
                createNextTable();
            });
        };
        
        createNextTable();
    }

    addColumnsAndCreateIndexes() {
        ensureOltSchema(this.db).catch((err) => {
            console.error('Error ensuring OLT management schema:', err.message);
        });

        try {
            const { ensureStaticIpSchema } = require('./staticIpPool');
            ensureStaticIpSchema(this.db).catch((err) => {
                console.error('Error ensuring static IP pool schema:', err.message);
            });
        } catch (e) {
            console.warn('staticIpPool schema skip:', e.message);
        }

        // Kolom akun pengeluaran (subkategori) — DB lama dibuat sebelum kolom ini ada di CREATE TABLE
        this.db.run('ALTER TABLE expenses ADD COLUMN account_expenses TEXT', (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding account_expenses column to expenses:', err);
            } else if (!err) {
                console.log('Added account_expenses column to expenses table');
            }
        });

        this.db.run(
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
            (err) => {
                if (err) console.error('Error ensuring installation_jobs:', err.message);
                try {
                    const {
                        migrateInstallationJobsJobNumberUniqueAsync
                    } = require('../utils/migrateInstallationJobsJobNumberUnique');
                    migrateInstallationJobsJobNumberUniqueAsync(this.db);
                } catch (migErr) {
                    console.error('Error migrating installation_jobs job_number unique:', migErr.message);
                }
            }
        );
        this.db.run(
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
            (err) => {
                if (err) console.error('Error ensuring installation_job_status_history:', err.message);
            }
        );
        this.db.run(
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
                work_duration_seconds INTEGER,
                odp TEXT,
                sn TEXT,
                signal_level TEXT
            )`,
            (err) => {
                if (err) console.error('Error ensuring trouble_reports:', err.message);
            }
        );
        [
            'ALTER TABLE trouble_reports ADD COLUMN odp TEXT',
            'ALTER TABLE trouble_reports ADD COLUMN sn TEXT',
            'ALTER TABLE trouble_reports ADD COLUMN signal_level TEXT',
            'ALTER TABLE trouble_reports ADD COLUMN progress_updated_at TEXT',
            'ALTER TABLE trouble_reports ADD COLUMN admin_seen_at TEXT',
        ].forEach((sql) => {
            this.db.run(sql, (err) => {
                if (err && !/duplicate column/i.test(String(err.message || ''))) {
                    console.error('Error ensuring trouble_reports tech cols:', err.message);
                }
            });
        });

        this.db.run(
            `CREATE TABLE IF NOT EXISTS customer_portal_package_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                customer_id INTEGER NOT NULL,
                customer_username TEXT,
                customer_name TEXT,
                customer_phone TEXT,
                current_package_name TEXT,
                current_speed TEXT,
                target_package_name TEXT NOT NULL,
                target_speed TEXT,
                target_price_rupiah INTEGER,
                note TEXT,
                status TEXT DEFAULT 'pending',
                created_at DATETIME DEFAULT (datetime('now','localtime')),
                FOREIGN KEY (customer_id) REFERENCES customers(id)
            )`,
            (err) => {
                if (err && !String(err.message || '').includes('already exists')) {
                    console.error('Error ensuring customer_portal_package_requests:', err.message);
                }
            }
        );

        // Tambahkan kolom customer_id (tanpa UNIQUE di ALTER — SQLite menolak UNIQUE pada ADD COLUMN)
        this.db.run('ALTER TABLE customers ADD COLUMN customer_id TEXT', (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding customer_id column:', err);
            } else if (!err) {
                console.log('Added customer_id column to customers table');
                this.generateCustomerIdsForExistingCustomers();
            }
        });
        this.db.run(
            'CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_customer_id ON customers(customer_id)',
            (err) => {
                if (err) console.error('Error creating index for customer_id:', err);
            }
        );
        
        // Tambahkan kolom pppoe_username jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN pppoe_username TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding pppoe_username column:', err);
            }
        });

        this.db.run("ALTER TABLE customers ADD COLUMN created_at DATETIME", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding created_at column to customers:', err);
            } else if (!err) {
                console.log('Added created_at column to customers table');
            }
            this.db.run(
                `UPDATE customers SET created_at = join_date WHERE created_at IS NULL AND join_date IS NOT NULL`,
                (uErr) => {
                    if (uErr) console.error('Error backfilling customers.created_at:', uErr);
                }
            );
        });

        // Tambahkan kolom member_id ke invoices jika belum ada (untuk support member/hotspot billing)
        this.db.run("ALTER TABLE invoices ADD COLUMN member_id INTEGER REFERENCES members(id)", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding member_id column to invoices:', err);
            } else if (!err) {
                console.log('Added member_id column to invoices table');
            }
        });

        // Tambahkan kolom invoice_type ke invoices jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN invoice_type TEXT DEFAULT 'monthly'", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding invoice_type column to invoices:', err);
            } else if (!err) {
                console.log('Added invoice_type column to invoices table');
            }
        });

        // Tambahkan kolom package_name ke invoices jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN package_name TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding package_name column to invoices:', err);
            } else if (!err) {
                console.log('Added package_name column to invoices table');
            }
        });

        // Tambahkan kolom base_amount ke invoices jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN base_amount DECIMAL(10,2)", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding base_amount column to invoices:', err);
            } else if (!err) {
                console.log('Added base_amount column to invoices table');
            }
        });

        // Tambahkan kolom tax_rate ke invoices jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN tax_rate DECIMAL(5,2)", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding tax_rate column to invoices:', err);
            } else if (!err) {
                console.log('Added tax_rate column to invoices table');
            }
        });

        // Tambahkan kolom description ke invoices jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN description TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding description column to invoices:', err);
            } else if (!err) {
                console.log('Added description column to invoices table');
            }
        });

        // Tambahkan kolom payment_gateway jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN payment_gateway TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding payment_gateway column:', err);
            }
        });

        // Tambahkan kolom payment_token jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN payment_token TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding payment_token column:', err);
            }
        });

        // Tambahkan kolom payment_url jika belum ada
        this.db.run("ALTER TABLE invoices ADD COLUMN payment_url TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding payment_url column:', err);
            }
        });

        this.db.run('ALTER TABLE payments ADD COLUMN discount_amount REAL DEFAULT 0', (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding discount_amount to payments:', err);
            } else if (!err) {
                console.log('Added discount_amount column to payments table');
            }
        });

        const collectorPaymentAlters = [
            'ALTER TABLE payments ADD COLUMN collector_id INTEGER',
            'ALTER TABLE payments ADD COLUMN commission_amount DECIMAL(15,2) DEFAULT 0',
            "ALTER TABLE payments ADD COLUMN payment_type TEXT DEFAULT 'direct'",
            'ALTER TABLE payments ADD COLUMN remittance_status TEXT',
            'ALTER TABLE payments ADD COLUMN remittance_date DATETIME',
            'ALTER TABLE payments ADD COLUMN remittance_notes TEXT',
            'ALTER TABLE payments ADD COLUMN payment_proof TEXT'
        ];
        collectorPaymentAlters.forEach((sql) => {
            this.db.run(sql, (err) => {
                if (err && !err.message.includes('duplicate column name')) {
                    console.error('Error adding collector payment column:', err);
                }
            });
        });

        // Tambahkan kolom password ke customers untuk login via username/password
        this.db.run("ALTER TABLE customers ADD COLUMN password TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding password column to customers:', err);
            } else if (!err) {
                console.log('Added password column to customers table');
            }
        });

        // Tambahkan kolom area ke customers jika belum ada
        this.db.run("ALTER TABLE customers ADD COLUMN area TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding area column to customers:', err);
            } else if (!err) {
                console.log('Added area column to customers table');
            }
        });

        // Tambahkan kolom password ke members untuk login via username/password
        this.db.run("ALTER TABLE members ADD COLUMN password TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding password column to members:', err);
            } else if (!err) {
                console.log('Added password column to members table');
            }
        });

        // Tambahkan kolom area ke members jika belum ada
        this.db.run("ALTER TABLE members ADD COLUMN area TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding area column to members:', err);
            } else if (!err) {
                console.log('Added area column to members table');
            }
        });

        // Tambahkan kolom ktp_photo_path ke members jika belum ada
        this.db.run("ALTER TABLE members ADD COLUMN ktp_photo_path TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding ktp_photo_path column to members:', err);
            }
        });

        // Tambahkan kolom house_photo_path ke members jika belum ada
        this.db.run("ALTER TABLE members ADD COLUMN house_photo_path TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding house_photo_path column to members:', err);
            }
        });

        // Tambahkan kolom image ke packages jika belum ada
        this.db.run("ALTER TABLE packages ADD COLUMN image TEXT", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding image column to packages:', err);
            } else if (!err) {
                console.log('Added image column to packages table');
            }
        });

        // Tambahkan kolom member_id ke collector_assignments jika belum ada
        this.db.run("ALTER TABLE collector_assignments ADD COLUMN member_id INTEGER REFERENCES members(id)", (err) => {
            if (err && !err.message.includes('duplicate column name')) {
                console.error('Error adding member_id column to collector_assignments:', err);
            } else if (!err) {
                console.log('Added member_id column to collector_assignments table');
            }
        });

        // Skema lama collector_areas memakai area_name; kode baru memakai area.
        this._ensureCollectorAreasAreaColumn().catch((err) => {
            console.error('Error ensuring collector_areas.area column:', err);
        });

        // Manager Area (multi-wilayah, akses mirip admin minus Settingan)
        this.ensureAreaManagersTables().catch((err) => {
            console.error('Error ensuring area_managers tables:', err);
        });

        // Jabatan pimpinan master tenant (Komisaris, Direktur, Wakil Direktur)
        this.ensureMasterExecutivesTable().catch((err) => {
            console.error('Error ensuring master_executives table:', err);
        });

        // customer_id + invoice_id nullable di collector_payments (pembayaran app kolektor)
        this._ensureCollectorPaymentsTableSchema().catch((err) => {
            console.error('Error ensuring collector_payments schema:', err);
        });

        // Kolom limit bandwidth / NAS — dibutuhkan sync master paket ke packages.
        this._ensurePackagesLimitColumns().catch((err) => {
            console.error('Error ensuring packages limit columns:', err);
        });

        // Perbaiki FK rusak dari migrasi phone UNIQUE, lalu buat index/trigger ODP.
        this._repairCustomersBackupPhoneUniqueFk()
            .catch((err) => {
                console.error('Error repairing customers_backup_phone_unique_mig FKs:', err);
            })
            .finally(() => {
                this.createODPIndexes();
                this.createODPTriggers();
                this.createBillingPerformanceIndexes();
            });
    }

    async _repairCustomersBackupPhoneUniqueFk() {
        if (this._customersBackupFkRepaired) return;
        if (this._customersBackupFkRepairPromise) return this._customersBackupFkRepairPromise;

        this._customersBackupFkRepairPromise = (async () => {
            const { repairCustomersBackupPhoneUniqueFk } = require('../utils/repairCustomersBackupFk');
            const result = await repairCustomersBackupPhoneUniqueFk(this.db);
            this._customersBackupFkRepaired = true;
            if (result.repaired.length) {
                console.log(`✅ Repaired broken customer FKs on: ${result.repaired.join(', ')}`);
            }
            return result;
        })();

        try {
            return await this._customersBackupFkRepairPromise;
        } catch (err) {
            this._customersBackupFkRepairPromise = null;
            throw err;
        }
    }

    /** Skema lama collector_areas memakai area_name; kode baru memakai area. */
    async _ensureCollectorAreasAreaColumn() {
        if (this._collectorAreasAreaColumnEnsured) return;
        if (this._collectorAreasAreaColumnPromise) return this._collectorAreasAreaColumnPromise;

        this._collectorAreasAreaColumnPromise = new Promise((resolve) => {
            this.db.all('PRAGMA table_info(collector_areas)', (err, cols) => {
                if (err) {
                    this._collectorAreasAreaColumnEnsured = true;
                    this._collectorAreasHasAreaName = false;
                    resolve();
                    return;
                }
                const names = new Set((cols || []).map((c) => c.name));
                this._collectorAreasHasAreaName = names.has('area_name');
                if (names.has('area')) {
                    this._collectorAreasAreaColumnEnsured = true;
                    resolve();
                    return;
                }
                this.db.run('ALTER TABLE collector_areas ADD COLUMN area TEXT', (alterErr) => {
                    if (alterErr && !String(alterErr.message || '').includes('duplicate')) {
                        console.error('Error adding area column to collector_areas:', alterErr);
                        this._collectorAreasAreaColumnEnsured = true;
                        resolve();
                        return;
                    }
                    if (!names.has('area_name')) {
                        this._collectorAreasAreaColumnEnsured = true;
                        resolve();
                        return;
                    }
                    this.db.run(
                        'UPDATE collector_areas SET area = area_name WHERE area IS NULL AND area_name IS NOT NULL',
                        (updateErr) => {
                            if (updateErr) {
                                console.error('Error backfilling collector_areas.area:', updateErr);
                            } else {
                                console.log('Migrated collector_areas.area_name → area');
                            }
                            this._collectorAreasAreaColumnEnsured = true;
                            resolve();
                        }
                    );
                });
            });
        });

        return this._collectorAreasAreaColumnPromise;
    }

    /** Kolom limit bandwidth & NAS di packages (sync master paket). */
    async _ensurePackagesLimitColumns() {
        if (this._packagesLimitColumnsEnsured) return;
        if (this._packagesLimitColumnsPromise) return this._packagesLimitColumnsPromise;

        const columns = [
            'router_id INTEGER',
            'nas_ip TEXT',
            'upload_limit TEXT',
            'download_limit TEXT',
            'burst_limit_upload TEXT',
            'burst_limit_download TEXT',
            'burst_threshold TEXT',
            'burst_time TEXT',
        ];

        this._packagesLimitColumnsPromise = new Promise((resolve) => {
            let pending = columns.length;
            const done = () => {
                pending -= 1;
                if (pending <= 0) {
                    this._packagesLimitColumnsEnsured = true;
                    resolve();
                }
            };
            columns.forEach((col) => {
                this.db.run(`ALTER TABLE packages ADD COLUMN ${col}`, (err) => {
                    if (err && !String(err.message || '').toLowerCase().includes('duplicate')) {
                        console.error(`Error adding packages.${col.split(' ')[0]}:`, err);
                    }
                    done();
                });
            });
        });

        return this._packagesLimitColumnsPromise;
    }
    
    createBillingPerformanceIndexes() {
        const indexes = [
            // Index untuk invoices - sangat penting untuk getBillingStats()
            'CREATE INDEX IF NOT EXISTS idx_invoices_created_at ON invoices(created_at)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_customer_id ON invoices(customer_id)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_due_date ON invoices(due_date)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_created_status ON invoices(created_at, status)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_invoice_type ON invoices(invoice_type)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_invoice_type_status ON invoices(invoice_type, status)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_tenant_created ON invoices(tenant_id, created_at)',
            'CREATE INDEX IF NOT EXISTS idx_invoices_tenant_created_status ON invoices(tenant_id, created_at, status)',
            // Index untuk customers
            'CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone)',
            // Cegah pelanggan ganda: nomor HP sama persis dalam 1 tenant (08… vs 62… tetap boleh beda langganan)
            'CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_tenant_phone ON customers(tenant_id, phone)',
            'CREATE INDEX IF NOT EXISTS idx_customers_username ON customers(username)',
            'CREATE INDEX IF NOT EXISTS idx_customers_status ON customers(status)'
        ];
        
        indexes.forEach(indexSQL => {
            this.db.run(indexSQL, (err) => {
                if (err) {
                    console.error('Error creating billing performance index:', err);
                } else {
                    console.log('✅ Created billing performance index:', indexSQL);
                }
            });
        });
    }

    createODPIndexes() {
        const indexes = [
            // Indexes untuk performa ODP dan Cable Network
            'CREATE INDEX IF NOT EXISTS idx_odps_location ON odps(latitude, longitude)',
            'CREATE INDEX IF NOT EXISTS idx_odps_status ON odps(status)',
            'CREATE INDEX IF NOT EXISTS idx_cable_routes_customer ON cable_routes(customer_id)',
            'CREATE INDEX IF NOT EXISTS idx_cable_routes_odp ON cable_routes(odp_id)',
            'CREATE INDEX IF NOT EXISTS idx_cable_routes_status ON cable_routes(status)',
            'CREATE INDEX IF NOT EXISTS idx_network_segments_start ON network_segments(start_odp_id)',
            'CREATE INDEX IF NOT EXISTS idx_network_segments_end ON network_segments(end_odp_id)',
            'CREATE INDEX IF NOT EXISTS idx_network_segments_status ON network_segments(status)',
            'CREATE INDEX IF NOT EXISTS idx_maintenance_logs_route ON cable_maintenance_logs(cable_route_id)',
            'CREATE INDEX IF NOT EXISTS idx_maintenance_logs_segment ON cable_maintenance_logs(network_segment_id)',
            'CREATE INDEX IF NOT EXISTS idx_maintenance_logs_date ON cable_maintenance_logs(maintenance_date)'
        ];

        indexes.forEach(indexSQL => {
            this.db.run(indexSQL, (err) => {
                if (err) {
                    console.error('Error creating ODP index:', err);
                }
            });
        });
    }

    createODPTriggers() {
        const triggers = [
            // Triggers untuk update timestamp
            `CREATE TRIGGER IF NOT EXISTS update_odps_updated_at 
                AFTER UPDATE ON odps
                FOR EACH ROW
            BEGIN
                UPDATE odps SET updated_at = datetime('now','localtime') WHERE id = NEW.id;
            END`,
            
            `CREATE TRIGGER IF NOT EXISTS update_cable_routes_updated_at 
                AFTER UPDATE ON cable_routes
                FOR EACH ROW
            BEGIN
                UPDATE cable_routes SET updated_at = datetime('now','localtime') WHERE id = NEW.id;
            END`,
            
            `CREATE TRIGGER IF NOT EXISTS update_network_segments_updated_at 
                AFTER UPDATE ON network_segments
                FOR EACH ROW
            BEGIN
                UPDATE network_segments SET updated_at = datetime('now','localtime') WHERE id = NEW.id;
            END`,
            
            `CREATE TRIGGER IF NOT EXISTS update_odp_connections_updated_at 
                AFTER UPDATE ON odp_connections
                FOR EACH ROW
            BEGIN
                UPDATE odp_connections SET updated_at = datetime('now','localtime') WHERE id = NEW.id;
            END`,
            
            // Triggers untuk update used_ports di ODP
            `CREATE TRIGGER IF NOT EXISTS update_odp_used_ports_insert
                AFTER INSERT ON cable_routes
                FOR EACH ROW
            BEGIN
                UPDATE odps SET used_ports = used_ports + 1 WHERE id = NEW.odp_id;
            END`,
            
            `CREATE TRIGGER IF NOT EXISTS update_odp_used_ports_delete
                AFTER DELETE ON cable_routes
                FOR EACH ROW
            BEGIN
                UPDATE odps SET used_ports = used_ports - 1 WHERE id = OLD.odp_id;
            END`,

            // Trigger untuk memutakhirkan used_ports saat cable_routes berpindah ODP
            `CREATE TRIGGER IF NOT EXISTS update_odp_used_ports_change
                AFTER UPDATE OF odp_id ON cable_routes
                FOR EACH ROW
                WHEN NEW.odp_id IS NOT OLD.odp_id
            BEGIN
                UPDATE odps SET used_ports = used_ports - 1 WHERE id = OLD.odp_id;
                UPDATE odps SET used_ports = used_ports + 1 WHERE id = NEW.odp_id;
            END`
        ];

        triggers.forEach(triggerSQL => {
            this.db.run(triggerSQL, (err) => {
                if (err) {
                    console.error('Error creating ODP trigger:', err);
                }
            });
        });

        this.purgeLegacyDemoSeedData();
    }

    /** Hapus kolektor/ODP demo bawaan migrasi — mencegah muncul kembali setelah restore/rollback. */
    purgeLegacyDemoSeedData() {
        const { purgeDemoSeedData } = require('../utils/demoSeedData');
        purgeDemoSeedData(this.db)
            .then((result) => {
                const removed = (result.collectorsRemoved || 0) + (result.odpsRemoved || 0);
                if (removed > 0) {
                    console.log(
                        `[billing] Demo seed guard: hapus ${result.collectorsRemoved || 0} kolektor, ${result.odpsRemoved || 0} ODP demo`
                    );
                }
            })
            .catch((err) => {
                console.warn('[billing] Demo seed guard gagal:', err.message);
            });
    }

    // Paket Management
    async createPackage(packageData) {
        // Tangkap tenant SINKRON sebelum callback sqlite.
        const tenantIdForRow = this._resolveTenantIdForInsert(packageData && packageData.tenant_id);
        return new Promise((resolve, reject) => {
            // Add columns if they don't exist (migration)
            const migrations = [
                'router_id INTEGER',
                'nas_ip TEXT',
                'upload_limit TEXT',
                'download_limit TEXT',
                'burst_limit_upload TEXT',
                'burst_limit_download TEXT',
                'burst_threshold TEXT',
                'burst_time TEXT'
            ];
            
            migrations.forEach(col => {
                this.db.run(`ALTER TABLE packages ADD COLUMN ${col}`, (err) => {
                    // Ignore error if column already exists
                });
            });
            
            const { 
                name, speed, price, tax_rate, description, pppoe_profile, image, router_id, nas_ip,
                upload_limit, download_limit, burst_limit_upload, burst_limit_download, 
                burst_threshold, burst_time 
            } = packageData;

            const billingOnly = Boolean(packageData.billing_only);
            const resolvedPppoeProfile = billingOnly
                ? null
                : (pppoe_profile !== undefined && pppoe_profile !== null && String(pppoe_profile).trim() !== ''
                    ? String(pppoe_profile).trim()
                    : 'default');
            const resolvedRouterId = billingOnly ? null : (router_id !== undefined && router_id !== null && router_id !== '' ? router_id : null);
            const resolvedNasIp = billingOnly ? null : (nas_ip !== undefined && nas_ip !== null && String(nas_ip).trim() !== '' ? String(nas_ip).trim() : null);
            
            const sql = `INSERT INTO packages (
                name, speed, price, tax_rate, description, pppoe_profile, image, router_id, nas_ip,
                upload_limit, download_limit, burst_limit_upload, burst_limit_download, 
                burst_threshold, burst_time, tenant_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
            
            this.db.run(sql, [
                name, 
                speed, 
                price, 
                tax_rate !== undefined ? tax_rate : 11.00, 
                description, 
                resolvedPppoeProfile, 
                image || null, 
                resolvedRouterId,
                resolvedNasIp,
                upload_limit || null,
                download_limit || null,
                burst_limit_upload || null,
                burst_limit_download || null,
                burst_threshold || null,
                burst_time || null,
                tenantIdForRow
            ], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({
                        id: this.lastID,
                        ...packageData,
                        pppoe_profile: resolvedPppoeProfile,
                        router_id: resolvedRouterId,
                        nas_ip: resolvedNasIp,
                        tenant_id: tenantIdForRow
                    });
                }
            });
        });
    }

    async getPackages() {
        const { hasTenantContext, getTenantId } = require('./platform/tenantContext');
        if (hasTenantContext()) {
            try {
                const masterPackageService = require('./platform/masterPackageService');
                const tenantId = getTenantId();
                const masterPkgs = await masterPackageService.getTenantActivePackages(tenantId);
                const legacy = await new Promise((resolve, reject) => {
                    const sql = `SELECT * FROM packages WHERE is_active = 1 AND tenant_id = ? AND master_package_id IS NULL ORDER BY price ASC`;
                    this.db.all(sql, [tenantId], (err, rows) => (err ? reject(err) : resolve(rows || [])));
                });
                if (masterPkgs.length || legacy.length) {
                    return [...masterPkgs, ...legacy];
                }
            } catch (err) {
                console.warn('[billing] getPackages master fallback:', err.message);
            }
        }

        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM packages WHERE is_active = 1${_t.sql} ORDER BY price ASC`;
            
            this.db.all(sql, _t.params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getPackageById(id) {
        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            const sql = `SELECT * FROM packages WHERE id = ?${_t.sql}`;
            
            this.db.get(sql, [id, ..._t.params], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    async updatePackage(id, packageData) {
        return new Promise((resolve, reject) => {
            // Add columns if they don't exist (migration)
            const migrations = [
                'router_id INTEGER',
                'nas_ip TEXT',
                'upload_limit TEXT',
                'download_limit TEXT',
                'burst_limit_upload TEXT',
                'burst_limit_download TEXT',
                'burst_threshold TEXT',
                'burst_time TEXT'
            ];
            
            migrations.forEach(col => {
                this.db.run(`ALTER TABLE packages ADD COLUMN ${col}`, (err) => {
                    // Ignore error if column already exists
                });
            });
            
            const { 
                name, speed, price, tax_rate, description, pppoe_profile, image, router_id, nas_ip,
                upload_limit, download_limit, burst_limit_upload, burst_limit_download, 
                burst_threshold, burst_time 
            } = packageData;

            const billingOnly = Boolean(packageData.billing_only);
            const resolvedPppoeProfile = billingOnly
                ? null
                : (pppoe_profile !== undefined && pppoe_profile !== null && String(pppoe_profile).trim() !== ''
                    ? String(pppoe_profile).trim()
                    : 'default');
            const resolvedRouterId = billingOnly ? null : (router_id !== undefined && router_id !== null && router_id !== '' ? router_id : null);
            const resolvedNasIp = billingOnly ? null : (nas_ip !== undefined && nas_ip !== null && String(nas_ip).trim() !== '' ? String(nas_ip).trim() : null);
            
            const sql = `UPDATE packages SET 
                name = ?, speed = ?, price = ?, tax_rate = ?, description = ?, pppoe_profile = ?, 
                image = ?, router_id = ?, nas_ip = ?,
                upload_limit = ?, download_limit = ?, burst_limit_upload = ?, burst_limit_download = ?,
                burst_threshold = ?, burst_time = ?
                WHERE id = ?`;
            
            this.db.run(sql, [
                name, 
                speed, 
                price, 
                tax_rate || 0, 
                description, 
                resolvedPppoeProfile, 
                image || null, 
                resolvedRouterId,
                resolvedNasIp,
                upload_limit || null,
                download_limit || null,
                burst_limit_upload || null,
                burst_limit_download || null,
                burst_threshold || null,
                burst_time || null,
                id
            ], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({
                        id,
                        ...packageData,
                        pppoe_profile: resolvedPppoeProfile,
                        router_id: resolvedRouterId,
                        nas_ip: resolvedNasIp
                    });
                }
            });
        });
    }

    async deletePackage(id) {
        return new Promise((resolve, reject) => {
            const sql = `UPDATE packages SET is_active = 0 WHERE id = ?`;
            
            this.db.run(sql, [id], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, deleted: true });
                }
            });
        });
    }

    /**
     * Isolasi paket + profil PPPoE per tenant.
     * - Tolak/remap package_id milik tenant lain (cari by nama di tenant ini).
     * - Kanonikalkan pppoe_profile ke t{tenantId}_…
     * @param {{ strict?: boolean }} [options] strict=true (default) → throw jika paket asing tanpa padanan
     */
    async _enforceTenantPackageAndProfile(tenantId, packageId, pppoeProfile, options = {}) {
        const strict = options.strict !== false;
        const tid = parseInt(tenantId, 10);
        let nextPackageId = packageId != null && packageId !== '' ? parseInt(packageId, 10) : null;
        if (!Number.isFinite(nextPackageId)) nextPackageId = null;
        let nextProfile = pppoeProfile != null ? String(pppoeProfile).trim() : null;
        if (nextProfile === '') nextProfile = null;

        if (!Number.isFinite(tid) || tid < 1) {
            return { package_id: nextPackageId, pppoe_profile: nextProfile };
        }

        const dbGet = (sql, params = []) => new Promise((resolve, reject) => {
            this.db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
        });

        let pkgRow = null;
        if (nextPackageId != null) {
            pkgRow = await dbGet(`SELECT id, tenant_id, name, speed, pppoe_profile FROM packages WHERE id = ? LIMIT 1`, [nextPackageId]);
            if (pkgRow && Number(pkgRow.tenant_id) !== tid) {
                const local = await dbGet(
                    `SELECT id, tenant_id, name, speed, pppoe_profile FROM packages
                     WHERE tenant_id = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?))
                     ORDER BY CASE WHEN COALESCE(is_active, 1) = 1 THEN 0 ELSE 1 END
                     LIMIT 1`,
                    [tid, pkgRow.name]
                );
                if (local) {
                    console.warn(
                        `[TENANT-ISOLATION] Remap package_id ${nextPackageId} (tenant ${pkgRow.tenant_id}) → ${local.id} (tenant ${tid}) name="${pkgRow.name}"`
                    );
                    pkgRow = local;
                    nextPackageId = local.id;
                } else if (strict) {
                    const err = new Error(
                        `Paket #${nextPackageId} milik tenant lain dan tidak ada padanan nama di tenant ${tid}`
                    );
                    err.code = 'FOREIGN_PACKAGE';
                    throw err;
                } else {
                    console.warn(
                        `[TENANT-ISOLATION] Paket asing #${nextPackageId} (tenant ${pkgRow.tenant_id}) tanpa padanan di tenant ${tid} — profil tetap dikanonikalkan`
                    );
                    // biarkan package_id sementara; tetap kanonikalkan profil dari paket asing
                }
            } else if (!pkgRow) {
                nextPackageId = null;
            }
        }

        if ((!nextProfile || nextProfile.toLowerCase() === 'default') && pkgRow && pkgRow.pppoe_profile) {
            const fromPkg = String(pkgRow.pppoe_profile).trim();
            if (fromPkg) nextProfile = fromPkg;
        }

        if (nextProfile && nextProfile.toLowerCase() !== 'isolir') {
            try {
                const { toCanonicalTenantPppoeProfile } = require('../utils/tenantPppoeProfileOwnership');
                const speedHint = pkgRow ? (pkgRow.speed || pkgRow.pppoe_profile || pkgRow.name) : null;
                const canonical = toCanonicalTenantPppoeProfile(tid, nextProfile, speedHint);
                if (canonical) nextProfile = canonical;
            } catch (canonErr) {
                console.warn('[TENANT-ISOLATION] canonicalize profile:', canonErr.message);
            }
        }

        return { package_id: nextPackageId, pppoe_profile: nextProfile };
    }

    /**
     * tenant_id untuk INSERT — tangkap SINKRON di awal handler HTTP sebelum await apa pun
     * (ALS sering hilang setelah Promise yang resolve dari callback sqlite).
     * Prefer `explicitTenantId` dari req.tenantId / req.tenant.id.
     */
    _resolveTenantIdForInsert(explicitTenantId = null) {
        if (explicitTenantId != null && Number.isFinite(Number(explicitTenantId))) {
            return parseInt(explicitTenantId, 10);
        }
        if (hasTenantContext()) {
            return getTenantId();
        }
        return 1;
    }

    /**
     * Cek nomor HP sudah dipakai di tenant (exact match).
     * Format 08… vs 62… sengaja tidak disamakan (boleh 2 langganan).
     */
    async findCustomerByExactPhoneInTenant(phone, tenantId, excludeCustomerId = null) {
        const phoneStored = String(phone ?? '').trim();
        if (!phoneStored || tenantId == null) return null;
        return new Promise((resolve, reject) => {
            let sql = 'SELECT id, customer_id, name, phone, username FROM customers WHERE tenant_id = ? AND phone = ?';
            const params = [tenantId, phoneStored];
            if (excludeCustomerId != null) {
                sql += ' AND id != ?';
                params.push(excludeCustomerId);
            }
            sql += ' LIMIT 1';
            this.db.get(sql, params, (err, row) => {
                if (err) reject(err);
                else resolve(row || null);
            });
        });
    }

    // Customer Management
    async createCustomer(customerData) {
        const tenantIdForRow = this._resolveTenantIdForInsert(customerData && customerData.tenant_id);
        return new Promise(async (resolve, reject) => {
            // Pastikan database sudah siap
            if (!this.db) {
                console.error('❌ Database not initialized');
                return reject(new Error('Database not initialized'));
            }
            
            // Simpan reference database untuk digunakan di callback
            const db = this.db;
            const isMasterCtx = masterRecordGuard.isCurrentTenantMaster();
            let skipExternalSync = Boolean(customerData && customerData.__skip_external_sync) || isMasterCtx;
            const skipGenieacsSync = skipExternalSync || Boolean(customerData && customerData.__skip_genieacs_sync);
            const skipRadiusSync = skipExternalSync || Boolean(customerData && customerData.__skip_radius_sync);
            const masterOrigin = customerData.master_origin
                || (isMasterCtx ? 'dummy' : null);
            
            const { name, username, password, phone, pppoe_username, email, address, area, area_id, package_id, odp_id, pppoe_profile, status, auto_suspension, auto_suspension_day, billing_day, renewal_type, fix_date, static_ip, assigned_ip, mac_address, latitude, longitude, cable_type, cable_length, port_number, cable_status, cable_notes, ktp_photo_path, house_photo_path } = customerData;

            let resolvedPackageId = package_id;
            let resolvedPppoeProfile = pppoe_profile;
            try {
                const enforced = await this._enforceTenantPackageAndProfile(
                    tenantIdForRow,
                    resolvedPackageId,
                    resolvedPppoeProfile
                );
                resolvedPackageId = enforced.package_id;
                resolvedPppoeProfile = enforced.pppoe_profile;
            } catch (isoErr) {
                return reject(isoErr);
            }

            // Antisipasi double-submit / simpan ganda: tolak nomor HP yang sudah ada di tenant yang sama
            if (!customerData.__allow_duplicate_phone) {
                try {
                    const existingPhone = await this.findCustomerByExactPhoneInTenant(phone, tenantIdForRow);
                    if (existingPhone) {
                        const err = new Error('UNIQUE constraint failed: customers.phone');
                        err.code = 'DUPLICATE_PHONE';
                        err.existingCustomer = existingPhone;
                        return reject(err);
                    }
                } catch (phoneCheckErr) {
                    return reject(phoneCheckErr);
                }
            }
            
            // Username = login portal (UNIQUE). PPPoE = terpisah. Bentrok sering terjadi bila pola nama+tanggal sama.
            let finalUsername = (username && String(username).trim()) || this.generateUsername(phone);
            const explicitPppoe = pppoe_username != null && String(pppoe_username).trim() !== '';
            const hasStaticIpIntent = Boolean(
                (static_ip && String(static_ip).trim()) || (assigned_ip && String(assigned_ip).trim())
            );
            const wantsCreatePppoe = ['1', 'true', 'on', 'yes'].includes(
                String(customerData.create_pppoe_user ?? '').toLowerCase()
            );
            let autoPPPoEUsername;
            if (customerData.__billing_only_package) {
                autoPPPoEUsername = explicitPppoe ? String(pppoe_username).trim() : '';
            } else if (explicitPppoe) {
                autoPPPoEUsername = String(pppoe_username).trim();
            } else if (hasStaticIpIntent && !wantsCreatePppoe) {
                autoPPPoEUsername = null;
            } else {
                autoPPPoEUsername = this.generatePPPoEUsername(phone);
            }
            const pppoeUserStored =
                autoPPPoEUsername != null && String(autoPPPoEUsername).trim() !== ''
                    ? String(autoPPPoEUsername).trim()
                    : null;
            
            // Generate customer_id (6 digit numerik)
            let generatedCustomerId;
            try {
                generatedCustomerId = await this.generateCustomerId();
            } catch (genErr) {
                console.error('Error generating customer_id:', genErr);
                return reject(new Error('Failed to generate customer ID'));
            }
            
            // Normalisasi billing_day (1-28) — tetap untuk due-date / fallback invoice
            const normBillingDay = Math.min(Math.max(parseInt(billing_day ?? 15, 10) || 15, 1), 28);
            // renewal_type + fix_date (jatuh tempo)
            const normRenewalType = (renewal_type === 'fix_date' || renewal_type === 'renewal')
                ? renewal_type
                : 'fix_date';
            const normFixDate = normRenewalType === 'fix_date'
                ? Math.min(Math.max(parseInt(fix_date ?? normBillingDay, 10) || 15, 1), 28)
                : null;
            // Tanggal isolir per pelanggan (null = pakai pengaturan global auto_suspension_day)
            let normAutoSuspensionDay = null;
            if (auto_suspension_day !== undefined && auto_suspension_day !== null && String(auto_suspension_day).trim() !== '') {
                const asd = parseInt(auto_suspension_day, 10);
                if (Number.isFinite(asd)) {
                    normAutoSuspensionDay = Math.min(Math.max(asd, 1), 28);
                }
            }
            
            // Canonical status saja (hindari Active/Aktif/disable-isolir masuk lagi)
            const { normalizeCustomerStatusForWrite } = require('./customerStatus');
            const finalStatus = (status !== undefined && status !== null && String(status).trim() !== '')
                ? normalizeCustomerStatusForWrite(status, 'active')
                : 'active';

            // join_date/created_at dari import (YYYY-MM-DD) atau hari ini jika kosong
            let joinDateStored = `${getLocalTimestamp().replace(/ /, 'T')}+07:00`;
            if (customerData.join_date) {
                const d = String(customerData.join_date).slice(0, 10);
                if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
                    joinDateStored = `${d}T12:00:00+07:00`;
                }
            }
            
            // Default coordinates untuk Jakarta jika tidak ada koordinat
            // Jika tag lokasi tidak diisi, simpan NULL agar teknisi bisa update di lapangan.
            const finalLatitude = latitude !== undefined && latitude !== null && `${latitude}`.trim() !== ''
                ? parseFloat(latitude)
                : null;
            const finalLongitude = longitude !== undefined && longitude !== null && `${longitude}`.trim() !== ''
                ? parseFloat(longitude)
                : null;

            const baseInsertFields = [
                { name: 'customer_id', value: () => generatedCustomerId },
                { name: 'username', required: true, value: (loginUser) => loginUser },
                { name: 'password', value: () => password || null },
                { name: 'name', required: true, value: () => name },
                { name: 'phone', required: true, value: () => phone },
                { name: 'pppoe_username', value: () => pppoeUserStored },
                { name: 'email', value: () => email },
                { name: 'address', value: () => address },
                { name: 'area', value: () => area || null },
                { name: 'area_id', value: () => (area_id ? parseInt(area_id) : null) },
                { name: 'package_id', value: () => resolvedPackageId },
                { name: 'odp_id', value: () => customerData.odp_id || null },
                { name: 'pppoe_profile', value: () => resolvedPppoeProfile },
                { name: 'status', value: () => finalStatus },
                { name: 'auto_suspension', value: () => (isMasterCtx ? 0 : (auto_suspension !== undefined ? auto_suspension : 1)) },
                { name: 'auto_suspension_day', value: () => normAutoSuspensionDay },
                { name: 'billing_day', value: () => (normRenewalType === 'fix_date' ? (normFixDate || normBillingDay) : normBillingDay) },
                { name: 'renewal_type', value: () => normRenewalType },
                { name: 'fix_date', value: () => normFixDate },
                { name: 'static_ip', value: () => static_ip || null },
                { name: 'assigned_ip', value: () => assigned_ip || null },
                { name: 'mac_address', value: () => mac_address || null },
                {
                    name: 'connection_type',
                    value: () => {
                        if (customerData.connection_type === 'static_ip' || customerData.connection_type === 'pppoe') {
                            return customerData.connection_type;
                        }
                        return hasStaticIpIntent && !pppoeUserStored ? 'static_ip' : 'pppoe';
                    }
                },
                { name: 'latitude', value: () => finalLatitude },
                { name: 'longitude', value: () => finalLongitude },
                { name: 'cable_type', value: () => cable_type || null },
                { name: 'cable_length', value: () => cable_length || null },
                { name: 'port_number', value: () => port_number || null },
                { name: 'cable_status', value: () => cable_status || 'connected' },
                { name: 'cable_notes', value: () => cable_notes || null },
                { name: 'ktp_photo_path', value: () => ktp_photo_path || null },
                { name: 'house_photo_path', value: () => house_photo_path || null },
                { name: 'join_date', value: () => joinDateStored },
                { name: 'created_at', value: () => joinDateStored },
                { name: 'tenant_id', value: () => tenantIdForRow },
                { name: 'master_origin', value: () => masterOrigin },
                { name: 'source_tenant_id', value: () => customerData.source_tenant_id || null },
                { name: 'source_customer_id', value: () => customerData.source_customer_id || null },
                { name: 'source_tenant_name', value: () => customerData.source_tenant_name || null }
            ];

            let insertFields;
            try {
                const customerColumns = await new Promise((resolve, rejectCols) => {
                    db.all('PRAGMA table_info(customers)', (err, rows) => {
                        if (err) rejectCols(err);
                        else resolve(new Set((rows || []).map((row) => row.name)));
                    });
                });
                insertFields = baseInsertFields.filter((field) => {
                    if (customerColumns.has(field.name)) return true;
                    if (field.required) {
                        throw new Error(`Kolom wajib customers.${field.name} belum tersedia`);
                    }
                    logger.warn(`[BILLING] Kolom opsional customers.${field.name} belum ada, dilewati saat membuat pelanggan`);
                    return false;
                });
            } catch (schemaErr) {
                return reject(schemaErr);
            }

            const sql = `INSERT INTO customers (${insertFields.map((field) => field.name).join(', ')}) VALUES (${insertFields.map(() => '?').join(', ')})`;
            const insertParams = (loginUser) => insertFields.map((field) => field.value(loginUser));

            let lastInsertErr = null;
            let lastID = null;
            for (let attempt = 0; attempt < 10; attempt++) {
                try {
                    lastID = await new Promise((res, rej) => {
                        db.run(sql, insertParams(finalUsername), function (err) {
                            if (err) rej(err);
                            else res(this.lastID);
                        });
                    });
                    lastInsertErr = null;
                    break;
                } catch (err) {
                    lastInsertErr = err;
                    const uqLogin =
                        err.message &&
                        err.message.includes('UNIQUE') &&
                        (err.message.includes('customers.username') || err.message.includes('idx_customers_username'));
                    if (uqLogin && attempt < 9) {
                        const prev = finalUsername;
                        finalUsername = this.generateUsername(phone);
                        logger.warn(
                            `[BILLING] Bentrok username login portal "${prev}" → "${finalUsername}" (bukan PPPoE; percobaan ${attempt + 2}/10)`
                        );
                        continue;
                    }
                    return reject(err);
                }
            }
            if (lastInsertErr || lastID == null) {
                return reject(lastInsertErr || new Error('Gagal insert pelanggan'));
            }

            const customer = { id: lastID, ...customerData, username: finalUsername };
                    
                    // Jika ada data ODP, buat cable route otomatis
                    if (odp_id && !isMasterCtx) {
                        console.log(`🔧 Creating cable route for new customer ${finalUsername}, odp_id: ${odp_id}, cable_type: ${cable_type}`);
                        try {
                            // Insert cable route langsung ke database
                            const cableRouteSql = `
                                INSERT INTO cable_routes (customer_id, odp_id, cable_type, cable_length, port_number, status, notes)
                                VALUES (?, ?, ?, ?, ?, ?, ?)
                            `;
                            
                            db.run(cableRouteSql, [
                                lastID,
                                odp_id,
                                cable_type || 'Fiber Optic',
                                cable_length || 0,
                                port_number || 1,
                                cable_status || 'connected',
                                cable_notes || `Auto-created for customer ${name}`
                            ], function(err) {
                                if (err) {
                                    console.error(`❌ Error creating cable route for customer ${finalUsername}:`, err.message);
                                } else {
                                    console.log(`✅ Successfully created cable route for customer ${finalUsername}`);
                                }
                            });
                        } catch (cableError) {
                            console.error(`❌ Error creating cable route for customer ${finalUsername}:`, cableError.message);
                            // Jangan reject, karena customer sudah berhasil dibuat di billing
                        }
                    }
                    
                    // Jika ada nomor telepon dan PPPoE username, coba tambahkan tag ke GenieACS
                    // Tambahkan timeout dan error handling untuk mencegah delay
                    if (!skipGenieacsSync && phone && pppoeUserStored) {
                        try {
                            // Timeout untuk operasi GenieACS
                            const genieacsPromise = new Promise(async (resolve, reject) => {
                                const timeout = setTimeout(() => reject(new Error('GenieACS operation timeout')), 3000); // 3 second timeout
                                
                                try {
                                    const genieacs = require('./genieacs');
                                    // Cari device berdasarkan PPPoE Username
                                    const device = await genieacs.findDeviceByPPPoE(pppoeUserStored);
                                    
                                    if (device) {
                                        // Tambahkan tag nomor telepon ke device
                                        await genieacs.addTagToDevice(device._id, phone);
                                        console.log(`✅ Successfully added phone tag ${phone} to device ${device._id} for customer ${finalUsername} (PPPoE: ${pppoeUserStored})`);
                                    } else {
                                        console.log(`ℹ️ No device found with PPPoE Username ${pppoeUserStored} for customer ${finalUsername} - this is normal for new customers`);
                                    }
                                    clearTimeout(timeout);
                                    resolve();
                                } catch (genieacsError) {
                                    clearTimeout(timeout);
                                    reject(genieacsError);
                                }
                            });
                            
                            await genieacsPromise;
                        } catch (genieacsError) {
                            console.log(`⚠️ GenieACS integration skipped for customer ${finalUsername} (timeout or error): ${genieacsError.message}`);
                            // Jangan reject, karena customer sudah berhasil dibuat di billing
                        }
                    } else if (!skipGenieacsSync && phone && finalUsername && !customerData.__billing_only_package) {
                        // Fallback: coba dengan username jika pppoe_username tidak ada
                        try {
                            // Timeout untuk operasi GenieACS
                            const genieacsPromise = new Promise(async (resolve, reject) => {
                                const timeout = setTimeout(() => reject(new Error('GenieACS operation timeout')), 3000); // 3 second timeout
                                
                                try {
                                    const genieacs = require('./genieacs');
                                    const device = await genieacs.findDeviceByPPPoE(finalUsername);
                                    
                                    if (device) {
                                        await genieacs.addTagToDevice(device._id, phone);
                                        console.log(`✅ Successfully added phone tag ${phone} to device ${device._id} for customer ${finalUsername} (using username as PPPoE)`);
                                    } else {
                                        console.log(`ℹ️ No device found with PPPoE Username ${finalUsername} for customer ${finalUsername} - this is normal for new customers`);
                                    }
                                    clearTimeout(timeout);
                                    resolve();
                                } catch (genieacsError) {
                                    clearTimeout(timeout);
                                    reject(genieacsError);
                                }
                            });
                            
                            await genieacsPromise;
                        } catch (genieacsError) {
                            console.log(`⚠️ GenieACS integration skipped for customer ${finalUsername} (timeout or error): ${genieacsError.message}`);
                        }
                    }
                    
                    if (!skipRadiusSync) {
                        try {
                            const radiusSyncResult = await syncCustomerToRadius({
                                ...customerData,
                                username: finalUsername,
                                pppoe_username: pppoeUserStored || ''
                            }, customerData);
                            if (!radiusSyncResult.success && !radiusSyncResult.skipped) {
                                logger.warn(`[BILLING] RADIUS sync create warning for ${pppoeUserStored || '(none)'}: ${radiusSyncResult.message}`);
                            }
                        } catch (radiusSyncError) {
                            logger.warn(`[BILLING] RADIUS sync create error for ${pppoeUserStored || '(none)'}: ${radiusSyncError.message}`);
                        }
                    }

            resolve(customer);
        });
    }

    /** Tabel master `areas` (admin) dipakai untuk cocokkan area_id pelanggan dengan teks di collector_areas. */
    async _hasAreasReferenceTable() {
        return new Promise((resolve) => {
            this.db.all(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='areas'",
                [],
                (err, rows) => resolve(!err && rows && rows.length > 0)
            );
        });
    }

    /**
     * Pastikan tabel area_managers + area_manager_areas ada (Manager Area multi-wilayah).
     */
    async ensureAreaManagersTables() {
        if (this._areaManagersTablesEnsured) return;
        if (this._areaManagersTablesPromise) return this._areaManagersTablesPromise;

        this._areaManagersTablesPromise = new Promise((resolve) => {
            this.db.serialize(() => {
                this.db.run(
                    `CREATE TABLE IF NOT EXISTS area_managers (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        name TEXT NOT NULL,
                        username TEXT NOT NULL,
                        phone TEXT,
                        email TEXT,
                        password TEXT NOT NULL,
                        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'inactive', 'suspended')),
                        tenant_id INTEGER NOT NULL DEFAULT 1,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )`,
                    () => {
                        this.db.run(
                            `CREATE TABLE IF NOT EXISTS area_manager_areas (
                                id INTEGER PRIMARY KEY AUTOINCREMENT,
                                area_manager_id INTEGER NOT NULL,
                                area_id INTEGER NOT NULL,
                                tenant_id INTEGER NOT NULL DEFAULT 1,
                                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                                UNIQUE(area_manager_id, area_id),
                                FOREIGN KEY (area_manager_id) REFERENCES area_managers(id) ON DELETE CASCADE,
                                FOREIGN KEY (area_id) REFERENCES areas(id) ON DELETE CASCADE
                            )`,
                            () => {
                                this.db.run(
                                    `CREATE UNIQUE INDEX IF NOT EXISTS idx_area_managers_tenant_username
                                     ON area_managers(tenant_id, LOWER(TRIM(username)))`,
                                    () => {
                                        this.db.run(
                                            `CREATE INDEX IF NOT EXISTS idx_area_manager_areas_manager
                                             ON area_manager_areas(area_manager_id)`,
                                            () => {
                                                this._areaManagersTablesEnsured = true;
                                                resolve();
                                            }
                                        );
                                    }
                                );
                            }
                        );
                    }
                );
            });
        });

        return this._areaManagersTablesPromise;
    }

    /**
     * Daftar area_id yang ditugaskan ke Manager Area.
     */
    async getAreaManagerAreaIds(managerId, tenantId = null) {
        await this.ensureAreaManagersTables();
        const mid = parseInt(managerId, 10);
        if (!Number.isFinite(mid) || mid <= 0) return [];
        return new Promise((resolve) => {
            const params = [mid];
            let sql = 'SELECT area_id FROM area_manager_areas WHERE area_manager_id = ?';
            if (tenantId != null && Number.isFinite(Number(tenantId))) {
                sql += ' AND tenant_id = ?';
                params.push(Number(tenantId));
            }
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    console.error('getAreaManagerAreaIds:', err.message);
                    return resolve([]);
                }
                resolve((rows || []).map((r) => Number(r.area_id)).filter((id) => Number.isFinite(id)));
            });
        });
    }

    /**
     * SQL boolean: pelanggan berada di salah satu area_id Manager Area.
     * Cocokkan via c.area_id langsung atau teks c.area ↔ areas.nama_area/kode_area.
     * @returns {{ clause: string, params: any[] }}
     */
    _sqlCustomerInAreaIds(customerAlias = 'c', areaIds = []) {
        const ids = (areaIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0);
        if (!ids.length) {
            return { clause: '1=0', params: [] };
        }
        const ph = ids.map(() => '?').join(',');
        const c = customerAlias;
        return {
            clause: `(
                ${c}.area_id IN (${ph})
                OR (
                    TRIM(IFNULL(${c}.area, '')) != ''
                    AND EXISTS (
                        SELECT 1 FROM areas ar
                        WHERE ar.id IN (${ph})
                          AND ar.tenant_id = ${c}.tenant_id
                          AND (
                              LOWER(TRIM(IFNULL(ar.nama_area, ''))) = LOWER(TRIM(${c}.area))
                              OR (
                                  TRIM(IFNULL(ar.kode_area, '')) != ''
                                  AND LOWER(TRIM(ar.kode_area)) = LOWER(TRIM(${c}.area))
                              )
                          )
                    )
                )
            )`,
            params: [...ids, ...ids],
        };
    }

    /**
     * Cek apakah customerId masuk scope area manager (untuk validasi tulis).
     */
    async isCustomerInAreaManagerAreas(customerId, areaIds, tenantId = null) {
        const ids = (areaIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0);
        const cid = parseInt(customerId, 10);
        if (!ids.length || !Number.isFinite(cid) || cid <= 0) return false;
        const match = this._sqlCustomerInAreaIds('c', ids);
        return new Promise((resolve) => {
            const params = [cid, ...match.params];
            let sql = `SELECT 1 AS ok FROM customers c WHERE c.id = ? AND ${match.clause}`;
            if (tenantId != null && Number.isFinite(Number(tenantId))) {
                sql += ' AND c.tenant_id = ?';
                params.push(Number(tenantId));
            }
            sql += ' LIMIT 1';
            this.db.get(sql, params, (err, row) => {
                if (err) {
                    console.error('isCustomerInAreaManagerAreas:', err.message);
                    return resolve(false);
                }
                resolve(!!row);
            });
        });
    }

    async authenticateAreaManager(username, password, tenantId) {
        await this.ensureAreaManagersTables();
        const user = String(username || '').trim();
        const pass = String(password || '');
        const tid = parseInt(tenantId, 10);
        if (!user || !pass || !Number.isFinite(tid) || tid <= 0) return null;

        const bcrypt = require('bcrypt');
        return new Promise((resolve) => {
            this.db.get(
                `SELECT * FROM area_managers
                 WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))
                   AND tenant_id = ?
                   AND status = 'active'`,
                [user, tid],
                async (err, row) => {
                    if (err || !row || !row.password) return resolve(null);
                    let ok = false;
                    try {
                        ok = bcrypt.compareSync(pass, row.password);
                    } catch (_) {
                        ok = false;
                    }
                    if (!ok) return resolve(null);
                    const areaIds = await this.getAreaManagerAreaIds(row.id, tid);
                    resolve({ ...row, area_ids: areaIds });
                }
            );
        });
    }

    /**
     * Tabel akun jabatan pimpinan master tenant.
     * Komisaris, Direktur, dan Wakil Direktur login dengan akses admin utama.
     */
    async ensureMasterExecutivesTable() {
        if (this._masterExecutivesEnsured) return;
        if (this._masterExecutivesPromise) return this._masterExecutivesPromise;

        this._masterExecutivesPromise = new Promise((resolve) => {
            this.db.serialize(() => {
                this.db.run(
                    `CREATE TABLE IF NOT EXISTS master_executives (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        name TEXT NOT NULL,
                        username TEXT NOT NULL,
                        phone TEXT,
                        email TEXT,
                        password TEXT NOT NULL,
                        jabatan TEXT NOT NULL,
                        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'inactive', 'suspended')),
                        tenant_id INTEGER NOT NULL,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                    )`,
                    () => {
                        this.db.run(
                            `CREATE UNIQUE INDEX IF NOT EXISTS idx_master_executives_tenant_username
                             ON master_executives(tenant_id, LOWER(TRIM(username)))`,
                            () => {
                                this._masterExecutivesEnsured = true;
                                resolve();
                            }
                        );
                    }
                );
            });
        });

        return this._masterExecutivesPromise;
    }

    async authenticateMasterExecutive(username, password, tenantId) {
        await this.ensureMasterExecutivesTable();
        const user = String(username || '').trim();
        const pass = String(password || '');
        const tid = parseInt(tenantId, 10);
        if (!user || !pass || !Number.isFinite(tid) || tid <= 0) return null;

        const bcrypt = require('bcrypt');
        return new Promise((resolve) => {
            this.db.get(
                `SELECT id, name, username, phone, email, password, jabatan, status, tenant_id
                 FROM master_executives
                 WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))
                   AND tenant_id = ?
                   AND status = 'active'`,
                [user, tid],
                (err, row) => {
                    if (err || !row || !row.password) return resolve(null);
                    let ok = false;
                    try {
                        ok = bcrypt.compareSync(pass, row.password);
                    } catch (_) {
                        ok = false;
                    }
                    if (!ok) return resolve(null);
                    resolve({
                        id: row.id,
                        name: row.name,
                        username: row.username,
                        phone: row.phone || null,
                        email: row.email || null,
                        jabatan: row.jabatan,
                        status: row.status,
                        tenant_id: row.tenant_id,
                    });
                }
            );
        });
    }

    /** Nilai area di baris collector_areas (skema lama: area_name, skema baru: area). */
    _sqlCollectorAreaValueExpr(areaAlias = 'cra') {
        return `COALESCE(${areaAlias}.area, ${areaAlias}.area_name)`;
    }

    /** JOIN ON: customers.area teks ↔ collector_areas, wajib tenant yang sama. */
    _sqlCollectorAreasJoinForCustomer(customerAlias = 'c', areaAlias = 'cra') {
        const collectorAreaVal = this._sqlCollectorAreaValueExpr(areaAlias);
        return `(TRIM(IFNULL(${customerAlias}.area, '')) != ''
            AND LOWER(TRIM(${customerAlias}.area)) = LOWER(TRIM(${collectorAreaVal}))
            AND ${areaAlias}.tenant_id = ${customerAlias}.tenant_id)`;
    }

    /**
     * Nama kolektor sebagai scalar subquery (1 nilai per pelanggan).
     * Prioritas: penugasan manual (collector_assignments), lalu mapping area aktif.
     * Semua join di-scope tenant_id pelanggan — cegah kebocoran nama kolektor antar tenant
     * saat nama area sama (mis. PRIGI di beberapa ISP).
     */
    _sqlCollectorNameExpr(customerAlias = 'c') {
        const areaJoin = this._sqlCollectorAreasJoinForCustomer(customerAlias, 'cra');
        return `COALESCE(
            (
                SELECT col.name
                FROM collector_assignments ca
                INNER JOIN collectors col
                  ON col.id = ca.collector_id
                 AND col.tenant_id = ${customerAlias}.tenant_id
                WHERE ca.customer_id = ${customerAlias}.id
                  AND ca.tenant_id = ${customerAlias}.tenant_id
                ORDER BY ca.id ASC
                LIMIT 1
            ),
            (
                SELECT col.name
                FROM collector_areas cra
                INNER JOIN collectors col
                  ON col.id = cra.collector_id
                 AND col.tenant_id = ${customerAlias}.tenant_id
                WHERE ${areaJoin}
                  AND cra.tenant_id = ${customerAlias}.tenant_id
                ORDER BY cra.id ASC
                LIMIT 1
            )
        )`;
    }

    /**
     * SQL boolean: pelanggan c berada di wilayah yang sama dengan baris collector_areas (alias).
     * Mendukung c.area (teks) dan c.area_id → areas.nama_area / kode_area.
     * Wajib tenant sama pada collector_areas dan areas.
     */
    _sqlCustomerMatchesCollectorAreaRow(hasAreas, areaAlias = 'cra', customerAlias = 'c') {
        const a = areaAlias;
        const cust = customerAlias;
        const collectorAreaVal = this._sqlCollectorAreaValueExpr(a);
        const byCustomerAreaText = `(TRIM(IFNULL(${cust}.area, '')) != ''
            AND LOWER(TRIM(${cust}.area)) = LOWER(TRIM(${collectorAreaVal}))
            AND ${a}.tenant_id = ${cust}.tenant_id)`;
        if (!hasAreas) {
            return byCustomerAreaText;
        }
        return `(
            ${byCustomerAreaText}
            OR (
                ${cust}.area_id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM areas ar
                    WHERE ar.id = ${cust}.area_id
                      AND ar.tenant_id = ${cust}.tenant_id
                      AND ${a}.tenant_id = ${cust}.tenant_id
                    AND (
                        (TRIM(IFNULL(ar.nama_area, '')) != '' AND LOWER(TRIM(ar.nama_area)) = LOWER(TRIM(${collectorAreaVal})))
                        OR (TRIM(IFNULL(ar.kode_area, '')) != '' AND LOWER(TRIM(ar.kode_area)) = LOWER(TRIM(${collectorAreaVal})))
                    )
                )
            )
        )`;
    }

    /** Filter voucher bulanan (selaras dashboard & laporan kolektor). */
    _sqlInvoiceExcludeVoucher(hasInvoiceType) {
        if (hasInvoiceType) {
            return `(i.invoice_type != 'voucher' OR i.invoice_type IS NULL)`;
        }
        return `(i.invoice_number NOT LIKE 'INV-VCR-%' AND IFNULL(i.notes, '') NOT LIKE 'Voucher Hotspot%')`;
    }

    /** Cache PRAGMA kolom (invoice-list dipanggil berkali-kali). */
    _ensureBillingSchemaFlags() {
        if (this._billingSchemaFlags) {
            return Promise.resolve(this._billingSchemaFlags);
        }
        if (this._billingSchemaFlagsPromise) {
            return this._billingSchemaFlagsPromise;
        }
        this._billingSchemaFlagsPromise = new Promise((resolve, reject) => {
            this.db.all('PRAGMA table_info(customers)', (errC, customerColumns) => {
                if (errC) {
                    reject(errC);
                    return;
                }
                this.db.all('PRAGMA table_info(invoices)', (errI, invoiceColumns) => {
                    if (errI) {
                        reject(errI);
                        return;
                    }
                    this._billingSchemaFlags = {
                        hasRenewalType: (customerColumns || []).some((col) => col.name === 'renewal_type'),
                        hasFixDate: (customerColumns || []).some((col) => col.name === 'fix_date'),
                        hasCustomerId: (customerColumns || []).some((col) => col.name === 'customer_id'),
                        hasInvoiceType: (invoiceColumns || []).some((col) => col.name === 'invoice_type')
                    };
                    resolve(this._billingSchemaFlags);
                });
            });
        });
        return this._billingSchemaFlagsPromise;
    }

    /** WHERE + params bersama untuk invoice-list (list, count, summary). */
    /**
     * Klausa isolasi tenant untuk WHERE. WAJIB dipanggil SINKRON ketika membangun
     * SQL (jangan di dalam callback sqlite — AsyncLocalStorage hilang di sana).
     * Tanpa konteks tenant (scheduler/CLI lintas-tenant) → tidak memfilter (perilaku
     * lama/global). `alias` = alias tabel yang punya kolom tenant_id (mis. 'i', 'c').
     */
    _tenantWhere(alias = '') {
        if (!hasTenantContext()) return { sql: '', params: [] };
        const col = alias ? `${alias}.tenant_id` : 'tenant_id';
        return { sql: ` AND ${col} = ?`, params: [getTenantId()] };
    }

    /**
     * Isolasi tenant dari ID eksplisit (req.tenantId). Tidak bergantung ALS.
     * ID tidak valid → kosong (pemanggil HTTP harus fail-closed sendiri).
     */
    _tenantWhereExplicit(tenantId, alias = '') {
        const id = parseInt(tenantId, 10);
        if (!Number.isFinite(id) || id <= 0) return { sql: '', params: [] };
        const col = alias ? `${alias}.tenant_id` : 'tenant_id';
        return { sql: ` AND ${col} = ?`, params: [id] };
    }

    /**
     * Prefer tenantId opsi/argumen, fallback ALS. Untuk query HTTP jangan biarkan
     * kosong — caller harus menolak request jika hasilnya null.
     */
    _resolveTenantIdForRead(explicitTenantId = null) {
        if (explicitTenantId != null && Number.isFinite(Number(explicitTenantId))) {
            const id = parseInt(explicitTenantId, 10);
            if (id > 0) return id;
        }
        if (hasTenantContext()) {
            const id = parseInt(getTenantId(), 10);
            if (Number.isFinite(id) && id > 0) return id;
        }
        return null;
    }

    /**
     * Sama seperti _tenantWhere tapi mengembalikan bentuk `WHERE ...` untuk query
     * yang belum punya klausa WHERE. Tanpa konteks tenant → kosong.
     */
    _tenantWhereClause(alias = '') {
        if (!hasTenantContext()) return { sql: '', params: [] };
        const col = alias ? `${alias}.tenant_id` : 'tenant_id';
        return { sql: ` WHERE ${col} = ?`, params: [getTenantId()] };
    }

    /** Batas bulan YYYY-MM → [start, nextMonthStart) agar index created_at bisa dipakai. */
    _monthBounds(monthKey) {
        const match = String(monthKey || '').trim().match(/^(\d{4})-(\d{2})$/);
        if (!match) return null;
        const year = parseInt(match[1], 10);
        const month = parseInt(match[2], 10);
        if (!Number.isFinite(year) || month < 1 || month > 12) return null;
        const start = `${year}-${String(month).padStart(2, '0')}-01`;
        const nextMonth = month === 12 ? 1 : month + 1;
        const nextYear = month === 12 ? year + 1 : year;
        const end = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
        return { start, end };
    }

    _invoiceListNeedsCustomerJoin(filters = {}) {
        if (String(filters.search || filters.customer_username || '').trim()) return true;
        if (Object.prototype.hasOwnProperty.call(filters, 'area_ids')) return true;
        return filters.type === 'monthly' || filters.type === 'fix_date';
    }

    _invoiceListNeedsMemberJoin(filters = {}) {
        return Boolean(String(filters.search || filters.customer_username || '').trim());
    }

    _buildInvoiceListFilterSql(filters = {}, flags = {}) {
        let sql = '';
        const params = [];
        const {
            hasRenewalType = true,
            hasFixDate = true,
            hasCustomerId = true,
            hasInvoiceType = true
        } = flags;

        // Isolasi tenant (invoices.tenant_id).
        const _t = this._tenantWhere('i');
        if (_t.sql) { sql += _t.sql; params.push(..._t.params); }

        const monthBounds = this._monthBounds(filters.month);
        if (monthBounds) {
            sql += ` AND i.created_at >= ? AND i.created_at < ?`;
            params.push(monthBounds.start, monthBounds.end);
        } else if (filters.month) {
            sql += ` AND strftime('%Y-%m', i.created_at) = ?`;
            params.push(filters.month);
        }

        const searchPatch = this._appendInvoiceCustomerSearchFilter('', [], filters, {
            hasCustomerId,
            includeMembers: true
        });
        if (searchPatch.sql) {
            sql += searchPatch.sql;
            params.push(...searchPatch.params);
        }

        if (filters.status) {
            if (filters.status === 'overdue') {
                sql += ` AND i.status = 'unpaid' AND i.due_date < date('now','localtime')`;
            } else if (filters.status === 'unpaid') {
                sql += ` AND i.status = 'unpaid'`;
            } else {
                sql += ` AND i.status = ?`;
                params.push(filters.status);
            }
        }

        if (filters.type) {
            if (filters.type === 'monthly' && hasRenewalType) {
                sql += ` AND c.renewal_type = 'renewal'`;
            } else if (filters.type === 'fix_date' && hasRenewalType) {
                sql += ` AND c.renewal_type = 'fix_date'`;
            } else if (filters.type === 'manual' && hasInvoiceType) {
                sql += ` AND i.invoice_type = 'manual'`;
            }
        }

        // Manager Area: invoice hanya untuk pelanggan di area yang ditugaskan
        if (Object.prototype.hasOwnProperty.call(filters, 'area_ids')) {
            const areaScope = this._sqlCustomerInAreaIds('c', filters.area_ids || []);
            sql += ` AND i.customer_id IS NOT NULL AND ${areaScope.clause}`;
            params.push(...areaScope.params);
        }

        return { sql, params };
    }

    /** Ringkasan status untuk kartu di invoice-list (satu query, selaras filter). */
    async getInvoiceListSummaryWithFilters(filters = {}) {
        const flags = await this._ensureBillingSchemaFlags();
        const { sql: filterSql, params: filterParams } = this._buildInvoiceListFilterSql(filters, flags);
        const needCustomers = this._invoiceListNeedsCustomerJoin(filters);
        const needMembers = this._invoiceListNeedsMemberJoin(filters);
        const customerJoin = needCustomers
            ? `LEFT JOIN customers c ON i.customer_id = c.id AND c.tenant_id = i.tenant_id`
            : '';
        const memberJoin = needMembers
            ? `LEFT JOIN members m ON i.member_id = m.id AND m.tenant_id = i.tenant_id`
            : '';
        const sql = `
            SELECT
                COUNT(*) AS total,
                SUM(CASE WHEN i.status = 'paid' THEN 1 ELSE 0 END) AS paid,
                SUM(CASE WHEN i.status = 'unpaid' THEN 1 ELSE 0 END) AS unpaid,
                SUM(CASE WHEN i.status = 'unpaid' AND i.due_date < date('now','localtime') THEN 1 ELSE 0 END) AS overdue,
                COALESCE(SUM(i.amount), 0) AS total_amount,
                COALESCE(SUM(CASE WHEN i.status = 'paid' THEN i.amount ELSE 0 END), 0) AS paid_amount,
                COALESCE(SUM(CASE WHEN i.status = 'unpaid' THEN i.amount ELSE 0 END), 0) AS unpaid_amount,
                COALESCE(SUM(CASE WHEN i.status = 'unpaid' AND i.due_date < date('now','localtime') THEN i.amount ELSE 0 END), 0) AS overdue_amount
            FROM invoices i
            ${customerJoin}
            ${memberJoin}
            WHERE 1=1 ${filterSql}
        `;
        return new Promise((resolve, reject) => {
            this.db.get(sql, filterParams, (err, row) => {
                if (err) reject(err);
                else {
                    resolve({
                        total: Number(row && row.total) || 0,
                        paid: Number(row && row.paid) || 0,
                        unpaid: Number(row && row.unpaid) || 0,
                        overdue: Number(row && row.overdue) || 0,
                        total_amount: Number(row && row.total_amount) || 0,
                        paid_amount: Number(row && row.paid_amount) || 0,
                        unpaid_amount: Number(row && row.unpaid_amount) || 0,
                        overdue_amount: Number(row && row.overdue_amount) || 0
                    });
                }
            });
        });
    }

    /** Pencarian invoice-list: nama, username, PPPoE, HP, kode pelanggan, no invoice. */
    _appendInvoiceCustomerSearchFilter(sql, params, filters, options = {}) {
        const q = this._normalizeCustomerSearchQuery(filters.search || filters.customer_username);
        if (!q) return { sql: sql || '', params: [...params] };
        const keyword = this._buildCustomerKeywordSearch(q, 'c');
        const like = `%${this._escapeLikePattern(q)}%`;
        const extraParts = [`i.invoice_number LIKE ? ESCAPE '\\' COLLATE NOCASE`];
        const extraParams = [like];
        if (options.includeMembers) {
            extraParts.push(
                `IFNULL(m.name, '') LIKE ? ESCAPE '\\' COLLATE NOCASE`,
                `IFNULL(m.hotspot_username, '') LIKE ? ESCAPE '\\' COLLATE NOCASE`,
                `IFNULL(m.username, '') LIKE ? ESCAPE '\\' COLLATE NOCASE`
            );
            extraParams.push(like, like, like);
        }
        const combined = keyword.sql
            ? `(${keyword.sql} OR ${extraParts.join(' OR ')})`
            : `(${extraParts.join(' OR ')})`;
        return { sql: `${sql} AND ${combined}`, params: [...params, ...keyword.params, ...extraParams] };
    }

    /**
     * Total tagihan bulanan — definisi tunggal untuk dashboard & terima setoran.
     * scope: 'all' = seluruh invoice bulanan; 'collector_territory' = pool area/penugasan kolektor.
     */
    async getMonthlyTagihanTotals(month, year, options = {}) {
        // Tangkap tenant di awal (opsi eksplisit diprioritaskan karena pemanggil bisa
        // berada di dalam callback sqlite yang kehilangan AsyncLocalStorage).
        const _tId = (options.tenantId != null)
            ? options.tenantId
            : (hasTenantContext() ? getTenantId() : null);
        const scope = options.scope === 'collector_territory' ? 'collector_territory' : 'all';
        const m = parseInt(String(month), 10);
        const y = parseInt(String(year), 10);
        if (!Number.isFinite(m) || m < 1 || m > 12 || !Number.isFinite(y)) {
            return { total_tagihan: 0, total_lunas: 0, total_belum_lunas: 0 };
        }
        const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
        const endDate = new Date(y, m, 0).toISOString().split('T')[0];
        const hasAreas = await this._hasAreasReferenceTable();
        const hasInvoiceType = await new Promise((resolve) => {
            this.db.all('PRAGMA table_info(invoices)', (err, cols) => {
                if (err) resolve(false);
                else resolve((cols || []).some((c) => c.name === 'invoice_type'));
            });
        });
        const voucherExcl = this._sqlInvoiceExcludeVoucher(hasInvoiceType);
        let poolSql = '';
        let areaSql = '';
        let areaParams = [];
        if (Array.isArray(options.areaIds)) {
            const areaScope = this._sqlCustomerInAreaIds('cust', options.areaIds);
            areaSql = ` AND ${areaScope.clause}`;
            areaParams = areaScope.params;
        }
        if (scope === 'collector_territory') {
            const areaMatch = this._sqlCustomerMatchesCollectorAreaRow(hasAreas, 'ca', 'cust');
            poolSql = `AND (
                EXISTS (SELECT 1 FROM collector_areas ca WHERE ${areaMatch})
                OR EXISTS (SELECT 1 FROM collector_assignments casm WHERE casm.customer_id = cust.id)
            )`;
        }
        // Isolasi multi-tenant berdasar pelanggan (cust.tenant_id).
        const _tScope = _tId != null;
        const tenantSql = _tScope ? ' AND cust.tenant_id = ?' : '';
        const sql = `
            SELECT
                COUNT(*) AS count_total,
                COALESCE(SUM(sub.amount), 0) AS total_tagihan,
                COALESCE(SUM(CASE WHEN sub.status = 'paid' THEN 1 ELSE 0 END), 0) AS count_lunas,
                COALESCE(SUM(CASE WHEN sub.status = 'paid' THEN sub.amount ELSE 0 END), 0) AS total_lunas,
                COALESCE(SUM(CASE WHEN sub.status = 'unpaid' THEN 1 ELSE 0 END), 0) AS count_belum_lunas,
                COALESCE(SUM(CASE WHEN sub.status = 'unpaid' THEN sub.amount ELSE 0 END), 0) AS total_belum_lunas
            FROM (
                SELECT DISTINCT i.id AS id, i.amount AS amount, i.status AS status
                FROM invoices i
                INNER JOIN customers cust ON cust.id = i.customer_id
                WHERE DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?
                  AND ${voucherExcl}
                  AND i.status IN ('paid', 'unpaid')
                  ${tenantSql}
                  ${poolSql}
                  ${areaSql}
            ) sub
        `;
        const tagihanParams = _tScope
            ? [startDate, endDate, _tId, ...areaParams]
            : [startDate, endDate, ...areaParams];
        return new Promise((resolve, reject) => {
            this.db.get(sql, tagihanParams, (err, row) => {
                if (err) reject(err);
                else {
                    resolve({
                        count_total: Number(row && row.count_total) || 0,
                        total_tagihan: Number(row && row.total_tagihan) || 0,
                        count_lunas: Number(row && row.count_lunas) || 0,
                        total_lunas: Number(row && row.total_lunas) || 0,
                        count_belum_lunas: Number(row && row.count_belum_lunas) || 0,
                        total_belum_lunas: Number(row && row.total_belum_lunas) || 0
                    });
                }
            });
        });
    }

    /** Seluruh invoice belum lunas (non-voucher) — piutang aktif, semua periode. */
    async getOutstandingUnpaidTotals(options = {}) {
        // Prioritaskan tenantId eksplisit (pemanggil bisa di dalam callback sqlite).
        const _tId = (options.tenantId != null)
            ? options.tenantId
            : (hasTenantContext() ? getTenantId() : null);
        const hasInvoiceType = await new Promise((resolve) => {
            this.db.all('PRAGMA table_info(invoices)', (err, cols) => {
                if (err) resolve(false);
                else resolve((cols || []).some((c) => c.name === 'invoice_type'));
            });
        });
        const voucherExcl = this._sqlInvoiceExcludeVoucher(hasInvoiceType);
        // Isolasi multi-tenant: filter piutang per tenant aktif.
        const _tScope = _tId != null;
        const tenantSql = _tScope ? ' AND i.tenant_id = ?' : '';
        let areaJoin = '';
        let areaSql = '';
        let areaParams = [];
        if (Array.isArray(options.areaIds)) {
            const areaScope = this._sqlCustomerInAreaIds('c', options.areaIds);
            areaJoin = ' INNER JOIN customers c ON c.id = i.customer_id';
            areaSql = ` AND ${areaScope.clause}`;
            areaParams = areaScope.params;
        }
        const sql = `
            SELECT COUNT(*) AS count_unpaid, COALESCE(SUM(i.amount), 0) AS total_unpaid
            FROM invoices i${areaJoin}
            WHERE i.status = 'unpaid' AND ${voucherExcl}${tenantSql}${areaSql}
        `;
        const outstandingParams = _tScope ? [_tId, ...areaParams] : [...areaParams];
        return new Promise((resolve, reject) => {
            this.db.get(sql, outstandingParams, (err, row) => {
                if (err) reject(err);
                else {
                    resolve({
                        count_unpaid: Number(row && row.count_unpaid) || 0,
                        total_unpaid: Number(row && row.total_unpaid) || 0
                    });
                }
            });
        });
    }

    /**
     * Kolektor yang "melihat" pelanggan ini di mobile (penugasan manual ∪ cocok area collector_areas).
     */
    async getCollectorIdsForCustomer(customerId) {
        const cid = parseInt(String(customerId), 10);
        if (!Number.isFinite(cid) || cid <= 0) return [];
        const hasAreas = await this._hasAreasReferenceTable();
        const areaRowMatch = this._sqlCustomerMatchesCollectorAreaRow(hasAreas, 'cra');
        const sql = `
            SELECT DISTINCT x.collector_id AS collector_id FROM (
                SELECT ca.collector_id AS collector_id
                FROM collector_assignments ca
                WHERE ca.customer_id = ?
                UNION
                SELECT cra.collector_id AS collector_id
                FROM customers c
                INNER JOIN collector_areas cra ON (${areaRowMatch})
                WHERE c.id = ?
            ) x
            WHERE x.collector_id IS NOT NULL
        `;
        return new Promise((resolve, reject) => {
            this.db.all(sql, [cid, cid], (err, rows) => {
                if (err) reject(err);
                else {
                    const out = [];
                    const seen = new Set();
                    for (const r of rows || []) {
                        const id = parseInt(String(r.collector_id), 10);
                        if (Number.isFinite(id) && id > 0 && !seen.has(id)) {
                            seen.add(id);
                            out.push(id);
                        }
                    }
                    resolve(out);
                }
            });
        });
    }

    /**
     * @param {object} [options]
     * @param {boolean} [options.skipRadius] lewati lookup profil RADIUS (mis. dashboard yang hanya butuh hitungan).
     */
    async getCollectorCustomers(collectorId, month = null, year = null, options = {}) {
        const hasAreas = await this._hasAreasReferenceTable();
        const areaRowMatch = this._sqlCustomerMatchesCollectorAreaRow(hasAreas, 'cra');
        const isYearRange = String(month) === 'all' || String(month) === '0';
        const hasYear = year != null && String(year).trim() !== '';
        const hasMonth = month != null && String(month).trim() !== '' && !isYearRange;
        // amount > 0: paket gratis (Rp0) tidak dihitung "belum lunas"
        const unpaidBillable = `i.status = 'unpaid' AND CAST(i.amount AS REAL) > 0`;
        const paidBillable = `i.status = 'paid' AND CAST(i.amount AS REAL) > 0`;
        const lifetimePaymentStatusSql = `
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND ${unpaidBillable}
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND ${paidBillable}
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as lifetime_payment_status`;
        let periodPaymentStatusSql;
        if (hasYear && isYearRange) {
            const y = String(year);
            periodPaymentStatusSql = `
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND strftime('%Y', i.created_at) = '${y}' 
                               AND ${unpaidBillable}
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND strftime('%Y', i.created_at) = '${y}' 
                               AND ${paidBillable}
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status`;
        } else if (hasYear && hasMonth) {
            const m = String(month).padStart(2, '0');
            const y = String(year);
            periodPaymentStatusSql = `
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND strftime('%m', i.created_at) = '${m}' 
                               AND strftime('%Y', i.created_at) = '${y}' 
                               AND ${unpaidBillable}
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND strftime('%m', i.created_at) = '${m}' 
                               AND strftime('%Y', i.created_at) = '${y}' 
                               AND ${paidBillable}
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status`;
        } else {
            periodPaymentStatusSql = `
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND ${unpaidBillable}
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND ${paidBillable}
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status`;
        }
        return new Promise(async (resolve, reject) => {
            // Isolasi tenant — kolektor hanya melihat pelanggan tenant-nya.
            const _t = this._tenantWhere('c');
            // Kita gabungkan customer yang di-mapping area-nya DAN yang di-mapping manual
            const sql = `
                SELECT DISTINCT c.*, p.name as package_name, p.price as package_price, p.image as package_image, p.tax_rate,
                       c.latitude, c.longitude,
                       r.name as router_name,
${periodPaymentStatusSql},
${lifetimePaymentStatusSql}
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id
                LEFT JOIN customer_router_map m ON m.customer_id = c.id
                LEFT JOIN routers r ON r.id = m.router_id
                WHERE (
                    -- Area: teks customers.area ATAU area_id → areas.nama_area/kode_area (sama seperti filter admin)
                    EXISTS (
                        SELECT 1 FROM collector_areas cra
                        WHERE cra.collector_id = ? AND ${areaRowMatch}
                    )
                    -- Filter Manual: customer yang di-mapping manual ke collector
                    OR EXISTS (
                        SELECT 1 FROM collector_assignments ca
                        WHERE ca.customer_id = c.id AND ca.collector_id = ?
                    )
                )${_t.sql}
                ORDER BY c.name ASC
            `;
            
            this.db.all(sql, [collectorId, collectorId, ..._t.params], async (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    // Calculate price with tax for each customer
                    let processedRows = rows.map(row => {
                        if (row.package_price && row.tax_rate !== null) {
                            row.package_price = this.calculatePriceWithTax(row.package_price, row.tax_rate);
                        }
                        return row;
                    });
                    
                    if (options.skipRadius) {
                        resolve(processedRows);
                        return;
                    }
                    // Jika menggunakan RADIUS mode, ambil profil dari RADIUS
                    try {
                        const { getUserAuthModeAsync, getRadiusConnection } = require('./mikrotik');
                        const authMode = await getUserAuthModeAsync();
                        
                        if (authMode === 'radius') {
                            const radiusConn = await getRadiusConnection();
                            const pppUsers = processedRows
                                .filter(c => String(c.master_origin || '') !== 'copied' && String(c.master_origin || '') !== 'dummy')
                                .map(c => (c.pppoe_username && String(c.pppoe_username).trim()) || (c.username && String(c.username).trim()))
                                .filter(u => u && u.length > 0);
                            
                            if (pppUsers.length > 0) {
                                const placeholders = pppUsers.map(() => '?').join(',');
                                const [radProfiles] = await radiusConn.execute(`
                                    SELECT username, value as profile 
                                    FROM radreply 
                                    WHERE username IN (${placeholders}) AND attribute = 'Mikrotik-Group'
                                `, pppUsers);
                                
                                const profileMap = {};
                                radProfiles.forEach(rp => { profileMap[rp.username] = rp.profile; });
                                
                                processedRows = processedRows.map(c => {
                                    if (String(c.master_origin || '') === 'copied' || String(c.master_origin || '') === 'dummy') {
                                        return c;
                                    }
                                    const user = (c.pppoe_username && String(c.pppoe_username).trim()) || (c.username && String(c.username).trim());
                                    if (user && profileMap[user]) c.pppoe_profile = profileMap[user];
                                    return c;
                                });
                            }
                            await radiusConn.end();
                        }
                    } catch (e) {
                        console.error('Error fetching RADIUS profiles for collector customers:', e.message);
                    }
                    
                    resolve(processedRows);
                }
            });
        });
    }

    async getCustomers(options = {}) {
        const tenantId = this._resolveTenantIdForRead(options.tenantId);
        const _t = tenantId != null
            ? this._tenantWhereExplicit(tenantId, 'c')
            : this._tenantWhere('c');
        return new Promise(async (resolve, reject) => {
            let whereClause = '';
            const params = [];
            const joinMonth = parseInt(String(options.joinMonth ?? ''), 10);
            const joinYear = parseInt(String(options.joinYear ?? ''), 10);
            if (Number.isFinite(joinMonth) && joinMonth >= 1 && joinMonth <= 12
                && Number.isFinite(joinYear) && joinYear >= 2000) {
                const startDate = `${joinYear}-${String(joinMonth).padStart(2, '0')}-01`;
                const nextMonth = joinMonth === 12 ? 1 : joinMonth + 1;
                const nextYear = joinMonth === 12 ? joinYear + 1 : joinYear;
                const endDate = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
                whereClause = ` WHERE ${this._customerJoinDateExpr('c')} >= date(?) AND ${this._customerJoinDateExpr('c')} < date(?)`;
                params.push(startDate, endDate);
            }
            // Isolasi tenant (customers.tenant_id).
            if (_t.sql) {
                whereClause = whereClause ? whereClause + _t.sql : ' WHERE c.tenant_id = ?';
                params.push(..._t.params);
            }

            const scopedAreaIds = options.area_ids ?? options.areaIds;
            if (scopedAreaIds !== undefined) {
                const areaScope = this._sqlCustomerInAreaIds('c', scopedAreaIds || []);
                whereClause = whereClause
                    ? `${whereClause} AND ${areaScope.clause}`
                    : ` WHERE ${areaScope.clause}`;
                params.push(...areaScope.params);
            }

            const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.image as package_image, p.tax_rate,
                       c.latitude, c.longitude,
                        r.name as router_name,
                       ${this._sqlCollectorNameExpr('c')} as collector_name,
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND i.status = 'unpaid' AND CAST(i.amount AS REAL) > 0
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND i.status = 'paid' AND CAST(i.amount AS REAL) > 0
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id
                LEFT JOIN customer_router_map m ON m.customer_id = c.id
                LEFT JOIN routers r ON r.id = m.router_id
                ${whereClause}
                ORDER BY c.join_date ASC, c.name ASC
            `;
            
            this.db.all(sql, params, async (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    // Calculate price with tax for each customer
                    let processedRows = rows.map(row => {
                        if (row.package_price && row.tax_rate !== null) {
                            row.package_price = this.calculatePriceWithTax(row.package_price, row.tax_rate);
                        }
                        return row;
                    });
                    
                    // Jika menggunakan RADIUS mode, ambil profil dari RADIUS untuk customer yang punya pppoe_username
                    try {
                        const { getUserAuthModeAsync, getRadiusConnection } = require('./mikrotik');
                        const authMode = await getUserAuthModeAsync();
                        
                        if (authMode === 'radius') {
                            const radiusConn = await getRadiusConnection();
                            
                            // Kumpulkan semua pppoe_username yang valid
                            const pppUsers = processedRows
                                .filter(c => String(c.master_origin || '') !== 'copied' && String(c.master_origin || '') !== 'dummy')
                                .map(c => (c.pppoe_username && String(c.pppoe_username).trim()) || (c.username && String(c.username).trim()))
                                .filter(u => u && u.length > 0);
                            
                            if (pppUsers.length > 0) {
                                // Batch query: ambil semua group sekaligus
                                const placeholders = pppUsers.map(() => '?').join(',');
                                const [allGroups] = await radiusConn.execute(
                                    `SELECT username, groupname FROM radusergroup WHERE username IN (${placeholders})`,
                                    pppUsers
                                );
                                
                                // Buat map untuk lookup cepat
                                // Jika user punya multiple groups, ambil yang pertama (biasanya hanya satu group per user)
                                const profileMap = new Map();
                                allGroups.forEach(g => {
                                    // Set group pertama yang ditemukan untuk setiap username
                                    // Jika ada multiple, yang terakhir akan menang (tapi seharusnya hanya satu)
                                    profileMap.set(g.username, g.groupname);
                                });
                                
                                // Update profil untuk setiap customer
                                processedRows.forEach(customer => {
                                    if (String(customer.master_origin || '') === 'copied' || String(customer.master_origin || '') === 'dummy') {
                                        return;
                                    }
                                    const pppUser = (customer.pppoe_username && String(customer.pppoe_username).trim()) || 
                                                   (customer.username && String(customer.username).trim());
                                    
                                    if (pppUser && profileMap.has(pppUser)) {
                                        // Gunakan profil dari RADIUS (ini adalah profil yang sebenarnya digunakan)
                                        customer.pppoe_profile = profileMap.get(pppUser);
                                        customer.pppoe_profile_source = 'radius'; // Flag untuk tracking
                                    }
                                });
                            }
                            
                            await radiusConn.end();
                        }
                    } catch (authError) {
                        // Jika error saat cek auth mode, tetap gunakan dari billing database
                        // logger.warn(`Failed to check auth mode or get RADIUS profiles: ${authError.message}`);
                    }
                    
                    resolve(processedRows);
                }
            });
        });
    }

    
    /** Tanggal efektif bergabung: join_date, fallback created_at. */
    _customerJoinDateExpr(alias = 'c') {
        return `date(COALESCE(${alias}.join_date, ${alias}.created_at))`;
    }

    async getCustomerStatsByMonth(month, year, filters = {}, options = {}) {
        const m = parseInt(String(month), 10);
        const y = parseInt(String(year), 10);
        const cjd = (a) => this._customerJoinDateExpr(a);
        const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
        const nextMonth = m === 12 ? 1 : m + 1;
        const nextYear = m === 12 ? y + 1 : y;
        const cohortEnd = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;
        const endDateLast = new Date(y, m, 0).toISOString().split('T')[0];

        const monthStr = String(m).padStart(2, '0');
        const yearStr = String(y);

        // Filter selain kolektor hanya mereferensi alias pelanggan (c.), aman untuk rename c.->c_sub./c_sum.
        let baseWhere = '';
        const filterParams = [];

        if (filters.search) {
            const keyword = this._buildCustomerKeywordSearch(filters.search, 'c');
            if (keyword.sql) {
                baseWhere += ` AND ${keyword.sql}`;
                filterParams.push(...keyword.params);
            }
        }
        if (filters.package_id) {
            baseWhere += ' AND c.package_id = ?';
            filterParams.push(filters.package_id);
        }
        if (filters.area) {
            const areaFilter = this._sqlCustomerMatchesAreaFilter('c', filters.area);
            baseWhere += ` AND ${areaFilter.clause}`;
            filterParams.push(...areaFilter.params);
        }
        if (Object.prototype.hasOwnProperty.call(filters, 'area_ids')) {
            const areaScope = this._sqlCustomerInAreaIds('c', filters.area_ids || []);
            baseWhere += ` AND ${areaScope.clause}`;
            filterParams.push(...areaScope.params);
        }

        // Filter kolektor dibangun per-alias (bukan regex rename) supaya JOIN & WHERE-nya
        // konsisten di subquery nominal — kalau tidak, ca./cra. jadi korelasi ke query luar
        // sehingga nominal tidak ikut terfilter walau jumlahnya benar.
        const hasAreasForCollector = filters.collector_id ? await this._hasAreasReferenceTable() : false;
        const collectorJoins = (custAlias, suffix) => {
            if (!filters.collector_id) return '';
            const caA = 'ca' + suffix;
            const craA = 'cra' + suffix;
            const areaMatch = this._sqlCustomerMatchesCollectorAreaRow(hasAreasForCollector, craA, custAlias);
            return ` LEFT JOIN collector_assignments ${caA} ON ${caA}.customer_id = ${custAlias}.id`
                 + ` LEFT JOIN collector_areas ${craA} ON (${areaMatch})`;
        };
        const collectorWhere = (suffix) =>
            filters.collector_id ? ` AND (ca${suffix}.collector_id = ? OR cra${suffix}.collector_id = ?)` : '';
        const collectorParams = filters.collector_id ? [filters.collector_id, filters.collector_id] : [];
        // Urutan param: filter dasar (search/package/area) dulu, lalu kolektor — selaras urutan klausa.
        filterParams.push(...collectorParams);

        // Isolasi tenant — prioritaskan tenantId eksplisit (hilang di callback sqlite / tanpa ALS).
        const _tId = (options.tenantId != null)
            ? Number(options.tenantId)
            : (hasTenantContext() ? Number(getTenantId()) : null);
        const tLit = Number.isFinite(_tId) && _tId > 0 ? _tId : null;
        const tenantC = tLit ? ` AND c.tenant_id = ${tLit}` : '';
        const tenantSub = tLit ? ` AND c_sub.tenant_id = ${tLit}` : '';
        const tenantSum = tLit ? ` AND c_sum.tenant_id = ${tLit}` : '';
        const invTenantSql = tLit ? ` AND i.tenant_id = ${tLit}` : '';

        const filterJoins = collectorJoins('c', '');
        const filterWhere = baseWhere + collectorWhere('') + tenantC;
        const fjSub = collectorJoins('c_sub', '_sub');
        const fwSub = baseWhere.replace(/\bc\./g, 'c_sub.') + collectorWhere('_sub') + tenantSub;
        const fjSum = collectorJoins('c_sum', '_sum');
        const fwSum = baseWhere.replace(/\bc\./g, 'c_sum.') + collectorWhere('_sum') + tenantSum;

        const hasInvoiceType = await new Promise((resolve) => {
            this.db.all('PRAGMA table_info(invoices)', (err, cols) => {
                if (err) resolve(false);
                else resolve((cols || []).some((c) => c.name === 'invoice_type'));
            });
        });
        const voucherExcl = this._sqlInvoiceExcludeVoucher(hasInvoiceType);

        const invoiceNominalSub = (extraInvoiceWhere = '', extraCustomerWhere = '') => `(
            SELECT COALESCE(SUM(sub.amount), 0)
            FROM (
                SELECT DISTINCT i.id AS id, i.amount AS amount
                FROM invoices i
                INNER JOIN customers c_sub ON c_sub.id = i.customer_id
                ${fjSub}
                WHERE DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?
                  AND ${voucherExcl}
                  AND ${cjd('c_sub')} < date(?)
                  ${extraInvoiceWhere}
                  ${extraCustomerWhere}
                  ${fwSub}
                  ${invTenantSql}
            ) sub
        )`;

        const nominalBaseParams = [startDate, endDateLast, cohortEnd, ...filterParams];

        /** Total paket (harga + pajak) per pelanggan — selaras penghitungan kartu Total / Isolir. */
        const packageNominalSub = (extraCustomerWhere = '') => `(
            SELECT COALESCE(SUM(line_amt), 0)
            FROM (
                SELECT c_sum.id AS id,
                    MAX(CASE WHEN p_sum.price IS NOT NULL
                        THEN CAST(ROUND(p_sum.price * (1.0 + COALESCE(p_sum.tax_rate, 0) / 100.0)) AS INTEGER)
                        ELSE 0 END) AS line_amt
                FROM customers c_sum
                LEFT JOIN packages p_sum ON p_sum.id = c_sum.package_id
                ${fjSum}
                WHERE ${cjd('c_sum')} < date(?)
                ${extraCustomerWhere}
                ${fwSum}
                GROUP BY c_sum.id
            )
        )`;

        const {
            sqlIsActive,
            sqlIsIsolir,
            sqlIsInactive
        } = require('./customerStatus');
        const sql = `
            SELECT 
                COUNT(DISTINCT c.id) as total,
                SUM(CASE WHEN ${sqlIsActive('c.status')} THEN 1 ELSE 0 END) as aktif,
                SUM(CASE WHEN ${sqlIsInactive('c.status')} THEN 1 ELSE 0 END) as nonaktif,
                SUM(CASE WHEN ${cjd('c')} >= date(?) AND ${cjd('c')} < date(?) AND ${cjd('c')} <= date('now','localtime') THEN 1 ELSE 0 END) as baru,
                SUM(CASE WHEN ${sqlIsIsolir('c.status')} THEN 1 ELSE 0 END) as isolir,
                (
                    SELECT COUNT(DISTINCT i.id)
                    FROM invoices i
                    JOIN customers c_sub ON c_sub.id = i.customer_id
                    ${fjSub}
                    WHERE DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?
                    AND i.status IN ('paid', 'unpaid')
                    AND ${voucherExcl}
                    ${fwSub}
                    ${invTenantSql}
                ) as total_tagihan,
                (
                    SELECT COUNT(DISTINCT i.id) 
                    FROM invoices i 
                    JOIN customers c_sub ON c_sub.id = i.customer_id
                    ${fjSub}
                    WHERE DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?
                    AND i.status = 'paid'
                    AND ${voucherExcl}
                    ${fwSub}
                    ${invTenantSql}
                ) as lunas,
                (
                    SELECT COUNT(DISTINCT i.id) 
                    FROM invoices i 
                    JOIN customers c_sub ON c_sub.id = i.customer_id
                    ${fjSub}
                    WHERE DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?
                    AND i.status = 'unpaid'
                    AND ${voucherExcl}
                    ${fwSub}
                    ${invTenantSql}
                ) as belum_lunas,
                ${packageNominalSub()} AS total_nominal,
                ${packageNominalSub(` AND ${sqlIsActive('c_sum.status')}`)} AS aktif_nominal,
                ${packageNominalSub(` AND ${sqlIsInactive('c_sum.status')}`)} AS nonaktif_nominal,
                ${invoiceNominalSub("AND i.status IN ('paid', 'unpaid')")} AS total_tagihan_nominal,
                ${invoiceNominalSub("AND i.status = 'paid'")} AS lunas_nominal,
                ${invoiceNominalSub("AND i.status = 'unpaid'")} AS belum_lunas_nominal,
                ${packageNominalSub(` AND ${sqlIsIsolir('c_sum.status')}`)} AS isolir_nominal,
                ${packageNominalSub(` AND ${cjd('c_sum')} >= date(?) AND ${cjd('c_sum')} < date(?) AND ${cjd('c_sum')} <= date('now','localtime')`)} AS baru_nominal
            FROM customers c
            ${filterJoins}
            WHERE ${cjd('c')} < date(?) ${filterWhere}
        `;

        const params = [
            startDate, cohortEnd,
            startDate, endDateLast, ...filterParams,
            startDate, endDateLast, ...filterParams,
            startDate, endDateLast, ...filterParams,
            cohortEnd, ...filterParams,
            cohortEnd, ...filterParams,
            cohortEnd, ...filterParams,
            ...nominalBaseParams,
            ...nominalBaseParams,
            ...nominalBaseParams,
            cohortEnd, ...filterParams,
            cohortEnd, startDate, cohortEnd, ...filterParams,
            cohortEnd, ...filterParams
        ];

        return new Promise((resolve, reject) => {
            this.db.get(sql, params, (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve({
                        total: (row && row.total) ? row.total : 0,
                        aktif: (row && row.aktif) ? row.aktif : 0,
                        nonaktif: (row && row.nonaktif) ? row.nonaktif : 0,
                        isolir: (row && row.isolir) ? row.isolir : 0,
                        total_tagihan: (row && row.total_tagihan) ? row.total_tagihan : 0,
                        lunas: (row && row.lunas) ? row.lunas : 0,
                        belum_lunas: (row && row.belum_lunas) ? row.belum_lunas : 0,
                        baru: (row && row.baru) ? row.baru : 0,
                        total_nominal: Number(row && row.total_nominal) || 0,
                        aktif_nominal: Number(row && row.aktif_nominal) || 0,
                        nonaktif_nominal: Number(row && row.nonaktif_nominal) || 0,
                        total_tagihan_nominal: Number(row && row.total_tagihan_nominal) || 0,
                        lunas_nominal: Number(row && row.lunas_nominal) || 0,
                        belum_lunas_nominal: Number(row && row.belum_lunas_nominal) || 0,
                        isolir_nominal: Number(row && row.isolir_nominal) || 0,
                        baru_nominal: Number(row && row.baru_nominal) || 0
                    });
                }
            });
        });
    }

    /** Escape wildcard LIKE agar keyword pengguna tidak jadi pola SQL. */
    _escapeLikePattern(value) {
        return String(value ?? '').replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    }

    /**
     * Pencarian pelanggan seragam (Kelola Pelanggan, input pembayaran, tiket, invoice).
     * Nama, username, PPPoE, HP (termasuk varian 08/62), kode pelanggan, alamat, email.
     * Beberapa kata diperlakukan AND supaya "budi santoso" tetap ketemu walau spasi di DB berbeda.
     */
    _normalizeCustomerSearchQuery(searchTerm) {
        return String(searchTerm || '')
            .trim()
            .replace(/[.,;|/+\-_]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    _buildCustomerKeywordSearch(searchTerm, alias = 'c') {
        const normalized = this._normalizeCustomerSearchQuery(searchTerm);
        const tokens = normalized.split(/\s+/).filter(Boolean).slice(0, 8);
        if (!tokens.length) return { sql: '', params: [] };

        const a = alias || 'c';
        const clauses = [];
        const params = [];
        const likeCol = (expr) => `${expr} LIKE ? ESCAPE '\\' COLLATE NOCASE`;

        for (const token of tokens) {
            const like = `%${this._escapeLikePattern(token)}%`;
            const parts = [
                likeCol(`${a}.name`),
                likeCol(`IFNULL(${a}.username, '')`),
                likeCol(`IFNULL(${a}.pppoe_username, '')`),
                likeCol(`IFNULL(${a}.phone, '')`),
                likeCol(`CAST(${a}.customer_id AS TEXT)`),
                likeCol(`CAST(${a}.id AS TEXT)`),
                likeCol(`IFNULL(${a}.address, '')`),
                likeCol(`IFNULL(${a}.email, '')`),
                likeCol(`IFNULL(${a}.area, '')`)
            ];
            const tokenParams = [like, like, like, like, like, like, like, like, like];

            const digits = String(token).replace(/\D/g, '');
            if (digits.length >= 3) {
                const variants = new Set(this.getIndonesianPhoneLookupVariants(token));
                variants.add(digits);
                for (const variant of variants) {
                    const vLike = `%${this._escapeLikePattern(variant)}%`;
                    parts.push(likeCol(`IFNULL(${a}.phone, '')`));
                    tokenParams.push(vLike);
                }
                parts.push(
                    likeCol(`REPLACE(REPLACE(REPLACE(REPLACE(IFNULL(${a}.phone,''), '+', ''), '-', ''), ' ', ''), '.', '')`)
                );
                tokenParams.push(`%${this._escapeLikePattern(digits)}%`);
            }

            clauses.push(`(${parts.join(' OR ')})`);
            params.push(...tokenParams);
        }

        return { sql: `(${clauses.join(' AND ')})`, params };
    }

    _customerKeywordRankOrderSql(searchTerm, alias = 'c') {
        const q = this._normalizeCustomerSearchQuery(searchTerm);
        const a = alias || 'c';
        if (!q) {
            return { sql: `${a}.name COLLATE NOCASE ASC`, params: [] };
        }
        const starts = `${this._escapeLikePattern(q)}%`;
        const contains = `%${this._escapeLikePattern(q)}%`;
        return {
            sql: `CASE
                    WHEN LOWER(IFNULL(${a}.name,'')) = LOWER(?) THEN 0
                    WHEN LOWER(IFNULL(${a}.username,'')) = LOWER(?) THEN 0
                    WHEN LOWER(IFNULL(${a}.pppoe_username,'')) = LOWER(?) THEN 0
                    WHEN IFNULL(${a}.phone,'') = ? THEN 0
                    WHEN CAST(${a}.customer_id AS TEXT) = ? THEN 0
                    WHEN CAST(${a}.id AS TEXT) = ? THEN 0
                    WHEN LOWER(IFNULL(${a}.name,'')) LIKE LOWER(?) ESCAPE '\\' THEN 1
                    WHEN LOWER(IFNULL(${a}.username,'')) LIKE LOWER(?) ESCAPE '\\' THEN 1
                    WHEN LOWER(IFNULL(${a}.pppoe_username,'')) LIKE LOWER(?) ESCAPE '\\' THEN 1
                    WHEN LOWER(IFNULL(${a}.name,'')) LIKE LOWER(?) ESCAPE '\\' THEN 2
                    WHEN LOWER(IFNULL(${a}.username,'')) LIKE LOWER(?) ESCAPE '\\' THEN 2
                    WHEN LOWER(IFNULL(${a}.pppoe_username,'')) LIKE LOWER(?) ESCAPE '\\' THEN 2
                    WHEN IFNULL(${a}.phone,'') LIKE ? ESCAPE '\\' THEN 2
                    WHEN CAST(${a}.customer_id AS TEXT) LIKE ? ESCAPE '\\' THEN 2
                    ELSE 3
                  END ASC, ${a}.name COLLATE NOCASE ASC`,
            params: [q, q, q, q, q, q, starts, starts, starts, contains, contains, contains, contains, contains]
        };
    }

    /** Fallback in-memory — sama token + varian HP seperti pencarian SQL Kelola Pelanggan. */
    customerRowMatchesKeyword(customer, searchTerm) {
        const tokens = this._normalizeCustomerSearchQuery(searchTerm).split(/\s+/).filter(Boolean).slice(0, 8);
        if (!tokens.length) return true;
        const c = customer || {};
        const haystacks = [
            String(c.name || ''),
            String(c.username || ''),
            String(c.pppoe_username || ''),
            String(c.phone || ''),
            String(c.customer_id || ''),
            String(c.id || ''),
            String(c.address || ''),
            String(c.email || ''),
            String(c.area || '')
        ].map((s) => s.toLowerCase());
        const phoneDigits = String(c.phone || '').replace(/\D/g, '');

        return tokens.every((token) => {
            const t = token.toLowerCase();
            if (haystacks.some((h) => h.includes(t))) return true;
            const digits = token.replace(/\D/g, '');
            if (digits.length >= 3) {
                const variants = this.getIndonesianPhoneLookupVariants(token);
                if (variants.some((v) => {
                    const vd = String(v).replace(/\D/g, '');
                    return (vd && phoneDigits.includes(vd)) || String(c.phone || '').includes(v);
                })) {
                    return true;
                }
            }
            return false;
        });
    }

    /** WHERE + params untuk daftar/export pelanggan (selaras filter bulan di admin). */
    _buildCustomersListWhereClause(filters = {}) {
        let whereClause = '';
        const params = [];
        const hasExplicitStatusFilter = Boolean(filters.status);

        if (hasTenantContext()) {
            whereClause += ' AND c.tenant_id = ?';
            params.push(getTenantId());
        }

        if (filters.status) {
            const status = String(filters.status).trim();
            const {
                sqlIsActive,
                sqlIsIsolir,
                sqlIsInactive
            } = require('./customerStatus');
            if (status === 'isolir' || status === 'suspended') {
                whereClause += ` AND ${sqlIsIsolir('c.status')}`;
            } else if (status === 'nonaktif' || status === 'inactive') {
                whereClause += ` AND ${sqlIsInactive('c.status')}`;
            } else if (status === 'aktif' || status === 'active') {
                // Hanya status aktif — isolir punya filter sendiri
                whereClause += ` AND ${sqlIsActive('c.status')}`;
            } else {
                whereClause += ' AND c.status = ?';
                params.push(status);
            }
        }

        if (filters.search) {
            const keyword = this._buildCustomerKeywordSearch(filters.search, 'c');
            if (keyword.sql) {
                whereClause += ` AND ${keyword.sql}`;
                params.push(...keyword.params);
            }
        }

        if (filters.package_id) {
            whereClause += ' AND c.package_id = ?';
            params.push(filters.package_id);
        }

        if (filters.area) {
            const areaFilter = this._sqlCustomerMatchesAreaFilter('c', filters.area);
            whereClause += ` AND ${areaFilter.clause}`;
            params.push(...areaFilter.params);
        }

        // Manager Area: batasi ke daftar area_id yang ditugaskan
        if (Object.prototype.hasOwnProperty.call(filters, 'area_ids')) {
            const areaScope = this._sqlCustomerInAreaIds('c', filters.area_ids || []);
            whereClause += ` AND ${areaScope.clause}`;
            params.push(...areaScope.params);
        }

        if (filters.collector_id) {
            const areaMatch = this._sqlCollectorAreasJoinForCustomer('c', 'cra');
            whereClause += ` AND (
                EXISTS (
                    SELECT 1 FROM collector_assignments ca
                    WHERE ca.customer_id = c.id AND ca.collector_id = ?
                )
                OR EXISTS (
                    SELECT 1 FROM collector_areas cra
                    INNER JOIN collectors col ON col.id = cra.collector_id
                    WHERE cra.collector_id = ? AND ${areaMatch}
                )
            )`;
            params.push(filters.collector_id, filters.collector_id);
        }

        if (filters.router_id) {
            whereClause += ' AND EXISTS (SELECT 1 FROM customer_router_map m WHERE m.customer_id = c.id AND m.router_id = ?)';
            params.push(filters.router_id);
        }

        if (filters.year && filters.month) {
            const year = filters.year;
            const month = String(filters.month).padStart(2, '0');
            const nextMonth = month === '12' ? '01' : String(parseInt(month, 10) + 1).padStart(2, '0');
            const nextYear = month === '12' ? String(parseInt(year, 10) + 1) : year;
            const startDate = `${year}-${month}-01`;
            const endDate = `${nextYear}-${nextMonth}-01`;

            whereClause += ` AND ${this._customerJoinDateExpr('c')} < date(?)`;
            params.push(endDate);

            if (!hasExplicitStatusFilter && filters.customer_type === 'baru') {
                whereClause += ` AND ${this._customerJoinDateExpr('c')} >= date(?) AND ${this._customerJoinDateExpr('c')} <= date('now','localtime')`;
                params.push(startDate);
            } else if (!hasExplicitStatusFilter && filters.customer_type === 'aktif') {
                const { sqlIsActive } = require('./customerStatus');
                whereClause += ` AND ${sqlIsActive('c.status')}`;
            } else if (!hasExplicitStatusFilter && filters.customer_type === 'isolir') {
                const { sqlIsIsolir } = require('./customerStatus');
                whereClause += ` AND ${sqlIsIsolir('c.status')}`;
            } else if (!hasExplicitStatusFilter && filters.customer_type === 'nonaktif') {
                const { sqlIsInactive } = require('./customerStatus');
                whereClause += ` AND ${sqlIsInactive('c.status')}`;
            }

            const endDateLast = new Date(parseInt(year, 10), parseInt(month, 10), 0).toISOString().split('T')[0];
            if (filters.payment_status === 'has_invoice') {
                whereClause += ` AND EXISTS (
                    SELECT 1 FROM invoices i 
                    WHERE i.customer_id = c.id 
                    AND DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?
                    AND i.status IN ('paid', 'unpaid')
                )`;
                params.push(startDate, endDateLast);
            } else if (filters.payment_status === 'paid') {
                whereClause += ` AND EXISTS (
                    SELECT 1 FROM invoices i 
                    WHERE i.customer_id = c.id 
                    AND DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?
                    AND i.status = 'paid' AND CAST(i.amount AS REAL) > 0
                ) AND NOT EXISTS (
                    SELECT 1 FROM invoices i 
                    WHERE i.customer_id = c.id 
                    AND DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?
                    AND i.status = 'unpaid' AND CAST(i.amount AS REAL) > 0
                )`;
                params.push(startDate, endDateLast, startDate, endDateLast);
            } else if (filters.payment_status === 'unpaid') {
                whereClause += ` AND EXISTS (
                    SELECT 1 FROM invoices i 
                    WHERE i.customer_id = c.id 
                    AND DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?
                    AND i.status = 'unpaid' AND CAST(i.amount AS REAL) > 0
                )`;
                params.push(startDate, endDateLast);
            } else if (filters.payment_status === 'no_invoice') {
                whereClause += ` AND NOT EXISTS (
                    SELECT 1 FROM invoices i 
                    WHERE i.customer_id = c.id 
                    AND DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?
                    AND i.status IN ('paid', 'unpaid')
                )`;
                params.push(startDate, endDateLast);
            }
        } else {
            if (!hasExplicitStatusFilter && filters.customer_type === 'aktif') {
                const { sqlIsActive } = require('./customerStatus');
                whereClause += ` AND ${sqlIsActive('c.status')}`;
            } else if (!hasExplicitStatusFilter && filters.customer_type === 'isolir') {
                const { sqlIsIsolir } = require('./customerStatus');
                whereClause += ` AND ${sqlIsIsolir('c.status')}`;
            } else if (!hasExplicitStatusFilter && filters.customer_type === 'nonaktif') {
                const { sqlIsInactive } = require('./customerStatus');
                whereClause += ` AND ${sqlIsInactive('c.status')}`;
            }

            if (filters.payment_status === 'has_invoice') {
                whereClause += ` AND EXISTS (
                    SELECT 1 FROM invoices i 
                    WHERE i.customer_id = c.id 
                    AND i.status IN ('paid', 'unpaid')
                )`;
            } else if (filters.payment_status === 'paid') {
                whereClause += ` AND NOT EXISTS (
                    SELECT 1 FROM invoices i 
                    WHERE i.customer_id = c.id 
                    AND i.status = 'unpaid'
                ) AND EXISTS (
                    SELECT 1 FROM invoices i 
                    WHERE i.customer_id = c.id 
                    AND i.status = 'paid'
                )`;
            } else if (filters.payment_status === 'unpaid') {
                whereClause += ` AND EXISTS (
                    SELECT 1 FROM invoices i 
                    WHERE i.customer_id = c.id 
                    AND i.status = 'unpaid'
                )`;
            } else if (filters.payment_status === 'no_invoice') {
                whereClause += ` AND NOT EXISTS (
                    SELECT 1 FROM invoices i 
                    WHERE i.customer_id = c.id 
                    AND i.status IN ('paid', 'unpaid')
                )`;
            }
        }

        return { whereClause, params };
    }

    _customersListBaseSql(whereClause) {
        return `
                SELECT c.*, p.name as package_name, p.price as package_price, p.image as package_image, p.tax_rate,
                       c.latitude, c.longitude,
                       (
                           SELECT r.name
                           FROM customer_router_map m
                           INNER JOIN routers r ON r.id = m.router_id
                           WHERE m.customer_id = c.id
                           ORDER BY m.rowid ASC
                           LIMIT 1
                       ) as router_name,
                       ${this._sqlCollectorNameExpr('c')} as collector_name,
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND i.status = 'unpaid'
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND i.status = 'paid'
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id
                WHERE 1=1 ${whereClause}
        `;
    }

    async _processCustomerListRows(rows) {
        let processedRows = rows.map((row) => {
            if (row.package_price && row.tax_rate !== null) {
                row.package_price = this.calculatePriceWithTax(row.package_price, row.tax_rate);
            }
            return row;
        });

        try {
            const { getUserAuthModeAsync, getRadiusConnection } = require('./mikrotik');
            const authMode = await getUserAuthModeAsync();

            if (authMode === 'radius') {
                const radiusConn = await getRadiusConnection();
                const pppUsers = processedRows
                    .filter((c) => String(c.master_origin || '') !== 'copied' && String(c.master_origin || '') !== 'dummy')
                    .map((c) => (c.pppoe_username && String(c.pppoe_username).trim()) || (c.username && String(c.username).trim()))
                    .filter((u) => u && u.length > 0);

                if (pppUsers.length > 0) {
                    const placeholders = pppUsers.map(() => '?').join(',');
                    const [allGroups] = await radiusConn.execute(
                        `SELECT username, groupname FROM radusergroup WHERE username IN (${placeholders})`,
                        pppUsers
                    );
                    const profileMap = new Map();
                    for (const g of allGroups || []) {
                        if (g.username && !profileMap.has(g.username)) {
                            profileMap.set(g.username, g.groupname);
                        }
                    }
                    processedRows.forEach((customer) => {
                        if (String(customer.master_origin || '') === 'copied' || String(customer.master_origin || '') === 'dummy') {
                            return;
                        }
                        const pppUser = (customer.pppoe_username && String(customer.pppoe_username).trim())
                            || (customer.username && String(customer.username).trim());
                        if (pppUser && profileMap.has(pppUser)) {
                            customer.pppoe_profile = profileMap.get(pppUser);
                            customer.pppoe_profile_source = 'radius';
                        }
                    });
                }
                await radiusConn.end();
            }
        } catch (authError) {
            /* tetap gunakan profil dari billing */
        }

        return processedRows;
    }

    /** Semua pelanggan sesuai filter halaman admin (tanpa pagination) — untuk export/backup. */
    async getCustomersFiltered(filters = {}) {
        const { whereClause, params } = this._buildCustomersListWhereClause(filters);
        const sql = `${this._customersListBaseSql(whereClause)} ORDER BY c.id DESC`;

        return new Promise((resolve, reject) => {
            this.db.all(sql, params, async (err, rows) => {
                if (err) {
                    reject(err);
                    return;
                }
                try {
                    resolve(await this._processCustomerListRows(rows || []));
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    // OPTIMASI: Get customers dengan pagination untuk menghindari load semua data sekaligus

    async getCustomersPaginated(limit = 50, offset = 0, filters = {}) {
        return new Promise(async (resolve, reject) => {
            const { whereClause, params } = this._buildCustomersListWhereClause(filters);

            const sql = `${this._customersListBaseSql(whereClause)}
                ORDER BY c.id DESC
                LIMIT ? OFFSET ?
            `;
            
            const queryParams = [...params, limit, offset];
            
            // Get total count untuk pagination (tanpa JOIN yang bisa fan-out)
            const countSql = `
                SELECT COUNT(*) as total
                FROM customers c
                WHERE 1=1 ${whereClause}
            `;
            
            this.db.get(countSql, params, async (err, countRow) => {
                if (err) {
                    reject(err);
                    return;
                }
                
                const totalCount = countRow ? countRow.total : 0;
                
                this.db.all(sql, queryParams, async (err, rows) => {
                    if (err) {
                        reject(err);
                    } else {
                        try {
                            const processedRows = await this._processCustomerListRows(rows || []);
                            resolve({
                                customers: processedRows,
                                totalCount: totalCount,
                                page: Math.floor(offset / limit) + 1,
                                totalPages: Math.ceil(totalCount / limit),
                                limit: limit,
                                offset: offset
                            });
                        } catch (processErr) {
                            reject(processErr);
                        }
                    }
                });
            });
        });
    }

    async getCustomerByUsername(username) {
        const _t = this._tenantWhere('c');
        return new Promise((resolve, reject) => {
            // Cari di kedua kolom: username dan pppoe_username
            const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.speed as package_speed, p.image as package_image, p.tax_rate, p.pppoe_profile as package_pppoe_profile
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id 
                WHERE (c.username = ? OR c.pppoe_username = ?)${_t.sql}
            `;
            
            this.db.get(sql, [username, username, ..._t.params], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    if (row && row.package_price && row.tax_rate !== null) {
                        // Calculate price with tax for customer display
                        row.package_price = this.calculatePriceWithTax(row.package_price, row.tax_rate);
                    }
                    resolve(row);
                }
            });
        });
    }

    // Search customers by name, phone, username, PPPoE, ID, alamat — sama dengan Kelola Pelanggan
    async searchCustomers(searchTerm, options = {}) {
        const tenantId = this._resolveTenantIdForRead(options.tenantId);
        const _t = tenantId != null
            ? this._tenantWhereExplicit(tenantId, 'c')
            : this._tenantWhere('c');
        const q = this._normalizeCustomerSearchQuery(searchTerm);
        const keyword = this._buildCustomerKeywordSearch(q, 'c');
        if (!keyword.sql) return [];
        const limitRaw = parseInt(options.limit, 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 200) : 100;
        const rank = this._customerKeywordRankOrderSql(q, 'c');
        const scopedAreaIds = options.area_ids ?? options.areaIds;
        let areaSql = '';
        let areaParams = [];
        if (scopedAreaIds !== undefined) {
            const areaScope = this._sqlCustomerInAreaIds('c', scopedAreaIds || []);
            areaSql = ` AND ${areaScope.clause}`;
            areaParams = areaScope.params;
        }

        return new Promise((resolve, reject) => {
            const sql = `
                SELECT c.id, c.customer_id, c.username, c.name, c.phone, c.email, c.address,
                       c.pppoe_username, c.package_id, c.status, c.join_date, c.area, c.area_id,
                       c.latitude, c.longitude, c.billing_day,
                       p.name AS package_name,
                       p.price AS package_price,
                       p.tax_rate AS package_tax_rate
                FROM customers c
                LEFT JOIN packages p ON c.package_id = p.id AND p.tenant_id = c.tenant_id
                WHERE ${keyword.sql}${_t.sql}${areaSql}
                ORDER BY ${rank.sql}
                LIMIT ?
            `;

            this.db.all(
                sql,
                [...keyword.params, ..._t.params, ...areaParams, ...rank.params, limit],
                (err, rows) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(rows || []);
                    }
                }
            );
        });
    }

    /**
     * Autocomplete input pembayaran / tiket / invoice — wajib tenant_id eksplisit, tanpa password.
     * Fail-closed: tanpa tenant atau query kosong → [].
     */
    async listCustomersForPaymentPicker(tenantId, searchTerm, options = {}) {
        const tid = parseInt(tenantId, 10);
        const q = this._normalizeCustomerSearchQuery(searchTerm);
        if (!Number.isFinite(tid) || tid <= 0 || q.length < 1) return [];
        const searchOpts = { tenantId: tid, limit: 100 };
        const scopedAreaIds = options.area_ids ?? options.areaIds;
        if (scopedAreaIds !== undefined) searchOpts.areaIds = scopedAreaIds;
        return this.searchCustomers(q, searchOpts);
    }

    async getUnpaidInvoicesForCustomer(customerId, tenantId) {
        const cid = parseInt(customerId, 10);
        const tid = parseInt(tenantId, 10);
        if (!Number.isFinite(cid) || cid <= 0 || !Number.isFinite(tid) || tid <= 0) return [];
        return new Promise((resolve, reject) => {
            this.db.all(
                `SELECT i.id, i.invoice_number, i.amount, i.status, i.due_date, i.created_at,
                        p.name as package_name
                 FROM invoices i
                 LEFT JOIN packages p ON i.package_id = p.id AND p.tenant_id = i.tenant_id
                 WHERE i.customer_id = ?
                   AND i.tenant_id = ?
                   AND i.status = 'unpaid'
                   AND CAST(i.amount AS REAL) > 0
                   AND EXISTS (
                        SELECT 1 FROM customers c
                        WHERE c.id = i.customer_id AND c.tenant_id = i.tenant_id
                   )
                 ORDER BY i.created_at DESC`,
                [cid, tid],
                (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                }
            );
        });
    }

    // Get customer by ID
    async getCustomerById(id) {
        const _t = this._tenantWhere('c');
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT c.*, p.name as package_name, p.speed, p.price, p.image as package_image, p.tax_rate
                FROM customers c
                LEFT JOIN packages p ON c.package_id = p.id
                WHERE c.id = ?${_t.sql}
            `;
            
            this.db.get(sql, [id, ..._t.params], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row || null);
                }
            });
        });
    }

    // Get customer by customer_id (6 digit ID)
    async getCustomerByCustomerId(customerId) {
        const _t = this._tenantWhere('c');
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.speed as package_speed, p.image as package_image, p.tax_rate
                FROM customers c
                LEFT JOIN packages p ON c.package_id = p.id
                WHERE c.customer_id = ?${_t.sql}
            `;
            
            this.db.get(sql, [customerId, ..._t.params], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row || null);
                }
            });
        });
    }

    async getCustomerByPhone(phone) {
        const _t = this._tenantWhere('c');
        return new Promise((resolve, reject) => {
            try {
                const exactPhone = String(phone ?? '').trim();
                const variants = this.getIndonesianPhoneLookupVariants(phone);
                if (!variants.length) {
                    resolve(null);
                    return;
                }
                if (exactPhone && !variants.includes(exactPhone)) {
                    variants.unshift(exactPhone);
                }
                const placeholders = variants.map(() => '?').join(', ');

                // Jika ada 2 langganan (08… vs 62…), utamakan nomor yang sama persis
                const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.speed as package_speed, p.image as package_image, p.tax_rate,
                       CASE 
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND i.status = 'unpaid'
                           ) THEN 'unpaid'
                           WHEN EXISTS (
                               SELECT 1 FROM invoices i 
                               WHERE i.customer_id = c.id 
                               AND i.status = 'paid'
                           ) THEN 'paid'
                           ELSE 'no_invoice'
                       END as payment_status
                FROM customers c 
                LEFT JOIN packages p ON c.package_id = p.id 
                WHERE c.phone IN (${placeholders})${_t.sql}
                ORDER BY CASE WHEN c.phone = ? THEN 0 ELSE 1 END, c.id ASC
                LIMIT 1
            `;

                this.db.get(sql, [...variants, ..._t.params, exactPhone], (err, row) => {
                    if (err) {
                        reject(err);
                    } else {
                        if (row && row.package_price && row.tax_rate !== null) {
                            // Calculate price with tax for customer display
                            row.package_price = this.calculatePriceWithTax(row.package_price, row.tax_rate);
                        }
                        resolve(row || null);
                    }
                });
            } catch (e) {
                reject(e);
            }
        });
    }

    async getCustomerByNameOrPhone(searchTerm) {
        const rows = await this.searchCustomers(searchTerm, { limit: 1 });
        return rows[0] || null;
    }

    async findCustomersByNameOrPhone(searchTerm) {
        return this.searchCustomers(searchTerm, { limit: 20 });
    }

    async updateCustomer(phone, customerData) {
        return this.updateCustomerByPhone(phone, customerData);
    }

    async updateCustomerByPhone(oldPhone, customerData) {
        return new Promise(async (resolve, reject) => {
            // Pastikan database sudah siap
            if (!this.db) {
                console.error('Database not initialized');
                return reject(new Error('Database not initialized'));
            }
            
            // Simpan reference database untuk digunakan di callback
            const db = this.db;
            const skipExternalSync = Boolean(customerData && customerData.__skip_external_sync);
            const skipGenieacsSync = skipExternalSync || Boolean(customerData && customerData.__skip_genieacs_sync);
            const skipRadiusSync = skipExternalSync || Boolean(customerData && customerData.__skip_radius_sync);
            
            const { name, username, password, phone, pppoe_username, email, address, area, package_id, odp_id, pppoe_profile, status, auto_suspension, billing_day, renewal_type, fix_date, latitude, longitude, static_ip, assigned_ip, mac_address, cable_type, cable_length, port_number, cable_status, cable_notes, ktp_photo_path, house_photo_path } = customerData;
            
            // Dapatkan data customer lama untuk membandingkan nomor telepon
            try {
                // Import/restore: gunakan id yang sudah di-resolve (hindari 08… vs 62… tertukar)
                let oldCustomer = null;
                if (customerData.__existing_id != null) {
                    oldCustomer = await this.getCustomerById(customerData.__existing_id);
                }
                if (!oldCustomer) {
                    oldCustomer = await this.getCustomerByPhone(oldPhone);
                }
                if (!oldCustomer) {
                    return reject(new Error('Pelanggan tidak ditemukan'));
                }
                await masterRecordGuard.assertCustomerWritable(this.db, oldCustomer.id);

                const nextPhone = String(phone || oldPhone || '').trim();
                if (
                    !customerData.__allow_duplicate_phone &&
                    nextPhone &&
                    nextPhone !== String(oldCustomer.phone || '').trim()
                ) {
                    const tenantIdForPhone = oldCustomer.tenant_id != null
                        ? parseInt(oldCustomer.tenant_id, 10)
                        : this._resolveTenantIdForInsert(customerData && customerData.tenant_id);
                    const phoneTaken = await this.findCustomerByExactPhoneInTenant(
                        nextPhone,
                        tenantIdForPhone,
                        oldCustomer.id
                    );
                    if (phoneTaken) {
                        const err = new Error('UNIQUE constraint failed: customers.phone');
                        err.code = 'DUPLICATE_PHONE';
                        err.existingCustomer = phoneTaken;
                        return reject(err);
                    }
                }
                
                const oldPPPoE = oldCustomer ? oldCustomer.pppoe_username : null;
                
                // Normalisasi billing_day (1-28) dengan fallback ke nilai lama atau 15
                const normBillingDay = Math.min(Math.max(parseInt(billing_day !== undefined ? billing_day : (oldCustomer?.billing_day ?? 15), 10) || 15, 1), 28);
                
                // Normalisasi renewal_type dan fix_date
                const normRenewalType = renewal_type || oldCustomer.renewal_type || 'renewal';
                const normFixDate = renewal_type === 'fix_date' ? 
                    (fix_date !== undefined ? Math.min(Math.max(parseInt(fix_date, 10) || 15, 1), 28) : (oldCustomer.fix_date || 15)) : 
                    null;
                
                const nextStaticIp = static_ip !== undefined ? (static_ip || null) : oldCustomer.static_ip;
                const nextAssignedIp = assigned_ip !== undefined ? (assigned_ip || null) : oldCustomer.assigned_ip;
                const nextPppoe = pppoe_username !== undefined ? pppoe_username : oldCustomer.pppoe_username;
                let nextConnectionType = customerData.connection_type;
                if (nextConnectionType !== 'static_ip' && nextConnectionType !== 'pppoe') {
                    const hasStatic = Boolean((nextStaticIp && String(nextStaticIp).trim()) || (nextAssignedIp && String(nextAssignedIp).trim()));
                    const hasPppoe = Boolean(nextPppoe && String(nextPppoe).trim());
                    nextConnectionType = hasStatic && !hasPppoe ? 'static_ip' : 'pppoe';
                }

                const tenantIdForIso = oldCustomer.tenant_id != null
                    ? parseInt(oldCustomer.tenant_id, 10)
                    : this._resolveTenantIdForInsert(customerData && customerData.tenant_id);
                let nextPackageId = package_id !== undefined ? package_id : oldCustomer.package_id;
                let nextPppoeProfile = pppoe_profile !== undefined ? pppoe_profile : oldCustomer.pppoe_profile;
                try {
                    const enforced = await this._enforceTenantPackageAndProfile(
                        tenantIdForIso,
                        nextPackageId,
                        nextPppoeProfile,
                        { strict: false }
                    );
                    nextPackageId = enforced.package_id;
                    nextPppoeProfile = enforced.pppoe_profile;
                } catch (isoErr) {
                    return reject(isoErr);
                }

                let sql = `UPDATE customers SET name = ?, username = ?, phone = ?, pppoe_username = ?, email = ?, address = ?, area = ?, area_id = ?, package_id = ?, odp_id = ?, pppoe_profile = ?, status = ?, auto_suspension = ?, billing_day = ?, renewal_type = ?, fix_date = ?, latitude = ?, longitude = ?, static_ip = ?, assigned_ip = ?, mac_address = ?, cable_type = ?, cable_length = ?, port_number = ?, cable_status = ?, cable_notes = ?, ktp_photo_path = ?, house_photo_path = ?, connection_type = ?`;
                let params = [
                    name !== undefined ? name : oldCustomer.name, 
                    username || oldCustomer.username, 
                    phone || oldPhone, 
                    nextPppoe, 
                    email !== undefined ? email : oldCustomer.email, 
                    address !== undefined ? address : oldCustomer.address, 
                    area !== undefined ? area : oldCustomer.area,
                    customerData.area_id !== undefined ? customerData.area_id : oldCustomer.area_id,
                    nextPackageId, 
                    odp_id !== undefined ? odp_id : oldCustomer.odp_id,
                    nextPppoeProfile, 
                    (() => {
                        const { normalizeCustomerStatusForWrite } = require('./customerStatus');
                        return status !== undefined && status !== null && String(status).trim() !== ''
                            ? normalizeCustomerStatusForWrite(status, oldCustomer.status || 'active')
                            : normalizeCustomerStatusForWrite(oldCustomer.status, 'active');
                    })(),
                    auto_suspension !== undefined ? auto_suspension : oldCustomer.auto_suspension, 
                    normBillingDay,
                    normRenewalType,
                    normFixDate,
                    latitude !== undefined ? parseFloat(latitude) : oldCustomer.latitude,
                    longitude !== undefined ? parseFloat(longitude) : oldCustomer.longitude,
                    nextStaticIp,
                    nextAssignedIp,
                    mac_address !== undefined ? (mac_address || null) : oldCustomer.mac_address,
                    cable_type !== undefined ? cable_type : oldCustomer.cable_type,
                    cable_length !== undefined ? cable_length : oldCustomer.cable_length,
                    port_number !== undefined ? port_number : oldCustomer.port_number,
                    cable_status !== undefined ? cable_status : oldCustomer.cable_status,
                    cable_notes !== undefined ? cable_notes : oldCustomer.cable_notes,
                    ktp_photo_path !== undefined ? ktp_photo_path : oldCustomer.ktp_photo_path,
                    house_photo_path !== undefined ? house_photo_path : oldCustomer.house_photo_path,
                    nextConnectionType
                ];

                if (password !== undefined) {
                    sql += `, password = ?`;
                    params.push(password);
                }

                sql += ` WHERE id = ?`;
                params.push(oldCustomer.id);
                
                db.run(sql, params, async function(err) {
                    if (err) {
                        reject(err);
                    } else {
                        // Jika nomor telepon atau PPPoE username berubah, update tag di GenieACS
                        const newPhone = phone || oldPhone;
                        if (!skipGenieacsSync && newPhone && (newPhone !== oldPhone || pppoe_username !== oldPPPoE)) {
                            try {
                                // Timeout untuk operasi GenieACS
                                const genieacsPromise = new Promise(async (resolve, reject) => {
                                    const timeout = setTimeout(() => reject(new Error('GenieACS operation timeout')), 3000); // 3 second timeout
                                    
                                    try {
                                        const genieacs = require('./genieacs');
                                        
                                        // Hapus tag lama jika ada
                                        if (oldPhone && oldPPPoE) {
                                            try {
                                                const oldDevice = await genieacs.findDeviceByPPPoE(oldPPPoE);
                                                if (oldDevice) {
                                                    await genieacs.removeTagFromDevice(oldDevice._id, oldPhone);
                                                    console.log(`Removed old phone tag ${oldPhone} from device ${oldDevice._id} for customer ${oldCustomer.username}`);
                                                }
                                            } catch (error) {
                                                console.warn(`Error removing old phone tag for customer ${oldCustomer.username}:`, error.message);
                                            }
                                        }
                                        
                                        // Tambahkan tag baru
                                        const pppoeToUse = pppoe_username || oldCustomer.username; // Fallback ke username jika pppoe_username kosong
                                        const device = await genieacs.findDeviceByPPPoE(pppoeToUse);
                                        
                                        if (device) {
                                            await genieacs.addTagToDevice(device._id, newPhone);
                                            console.log(`Successfully updated phone tag to ${newPhone} for device ${device._id} and customer ${oldCustomer.username} (PPPoE: ${pppoeToUse})`);
                                        } else {
                                            console.warn(`No device found with PPPoE Username ${pppoeToUse} for customer ${oldCustomer.username}`);
                                        }
                                        clearTimeout(timeout);
                                        resolve();
                                    } catch (genieacsError) {
                                        clearTimeout(timeout);
                                        reject(genieacsError);
                                    }
                                });
                                
                                await genieacsPromise;
                            } catch (genieacsError) {
                                console.error(`Error updating phone tag in GenieACS for customer ${oldCustomer.username} (timeout or error):`, genieacsError.message);
                                // Jangan reject, karena customer sudah berhasil diupdate di billing
                            }
                        }
                        
                        // Jika ada data ODP atau field kabel yang berubah, update cable route
                        if (
                            odp_id !== undefined ||
                            cable_type !== undefined ||
                            cable_length !== undefined ||
                            port_number !== undefined ||
                            cable_status !== undefined ||
                            cable_notes !== undefined
                        ) {
                            console.log(`🔧 Updating cable route for customer ${oldCustomer.username}, odp_id: ${odp_id}, cable_type: ${cable_type}`);
                            try {
                                const customerId = oldCustomer.id;
                                
                                // Cari cable route yang ada
                                const existingRoute = await new Promise((resolve, reject) => {
                                    db.get('SELECT * FROM cable_routes WHERE customer_id = ?', [customerId], (err, row) => {
                                        if (err) reject(err);
                                        else resolve(row);
                                    });
                                });
                                
                                if (existingRoute) {
                                    // Update cable route yang ada
                                    console.log(`📝 Found existing cable route for customer ${oldCustomer.username}, updating...`);
                                    console.log(`🔧 ODP: ${odp_id !== undefined ? odp_id : existingRoute.odp_id}, Port: ${port_number !== undefined ? port_number : existingRoute.port_number}`);
                                    const updateSql = `
                                        UPDATE cable_routes 
                                        SET odp_id = ?, cable_type = ?, cable_length = ?, port_number = ?, status = ?, notes = ?, updated_at = datetime('now','localtime')
                                        WHERE customer_id = ?
                                    `;
                                    
                                    db.run(updateSql, [
                                        odp_id !== undefined ? odp_id : existingRoute.odp_id,
                                        cable_type !== undefined ? cable_type : existingRoute.cable_type,
                                        cable_length !== undefined ? cable_length : existingRoute.cable_length,
                                        port_number !== undefined ? port_number : existingRoute.port_number,
                                        cable_status !== undefined ? cable_status : existingRoute.status,
                                        cable_notes !== undefined ? cable_notes : existingRoute.notes,
                                        customerId
                                    ], function(err) {
                                        if (err) {
                                            console.error(`❌ Error updating cable route for customer ${oldCustomer.username}:`, err.message);
                                        } else {
                                            console.log(`✅ Successfully updated cable route for customer ${oldCustomer.username}`);
                                        }
                                    });
                                } else if (odp_id) {
                                    // Buat cable route baru jika belum ada
                                    console.log(`📝 Creating new cable route for customer ${oldCustomer.username}...`);
                                    const cableRouteSql = `
                                        INSERT INTO cable_routes (customer_id, odp_id, cable_type, cable_length, port_number, status, notes)
                                        VALUES (?, ?, ?, ?, ?, ?, ?)
                                    `;
                                    
                                    db.run(cableRouteSql, [
                                        customerId,
                                        odp_id,
                                        cable_type || 'Fiber Optic',
                                        cable_length || 0,
                                        port_number || 1,
                                        cable_status || 'connected',
                                        cable_notes || `Auto-created for customer ${name}`
                                    ], function(err) {
                                        if (err) {
                                            console.error(`❌ Error creating cable route for customer ${oldCustomer.username}:`, err.message);
                                        } else {
                                            console.log(`✅ Successfully created cable route for customer ${oldCustomer.username}`);
                                        }
                                    });
                                }
                            } catch (cableError) {
                                console.error(`❌ Error handling cable route for customer ${oldCustomer.username}:`, cableError.message);
                                // Jangan reject, karena customer sudah berhasil diupdate di billing
                            }
                        }
                        
                        if (!skipRadiusSync) {
                            try {
                                const finalPPPoEUsername = pppoe_username !== undefined ? pppoe_username : oldCustomer.pppoe_username;
                                const finalUsername = username || oldCustomer.username;
                                const radiusSyncResult = await syncCustomerToRadius({
                                    ...oldCustomer,
                                    ...customerData,
                                    username: finalUsername,
                                    pppoe_username: finalPPPoEUsername
                                }, customerData);
                                if (!radiusSyncResult.success && !radiusSyncResult.skipped) {
                                    logger.warn(`[BILLING] RADIUS sync update warning for ${finalPPPoEUsername || finalUsername}: ${radiusSyncResult.message}`);
                                }
                            } catch (radiusSyncError) {
                                logger.warn(`[BILLING] RADIUS sync update error for ${oldCustomer.username}: ${radiusSyncError.message}`);
                            }
                        }

                        resolve({ username: oldCustomer.username, ...customerData });
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    async deleteCustomer(phone) {
        const customer = await this.getCustomerByPhone(phone);
        if (!customer) {
            throw new Error('Pelanggan tidak ditemukan');
        }
        return this._deleteCustomerRecord(customer);
    }

    async deleteCustomerById(id) {
        const customer = await this.getCustomerById(id);
        if (!customer) {
            throw new Error('Pelanggan tidak ditemukan');
        }
        return this._deleteCustomerRecord(customer);
    }

    async _deleteCustomerRecord(customer) {
        await masterRecordGuard.assertCustomerWritable(this.db, customer.id);
        const skipNetworkCleanup = masterRecordGuard.isDummyOrigin(customer)
            || masterRecordGuard.isCurrentTenantMaster();

        const mappedRouterId = await new Promise((resolve) => {
            this.db.get(
                'SELECT router_id FROM customer_router_map WHERE customer_id = ?',
                [customer.id],
                (err, row) => resolve(row && row.router_id ? row.router_id : null)
            );
        });

        await deleteCustomerRecord(this.dbPath, customer);
        if (skipNetworkCleanup) {
            return { username: customer.username, deleted: true };
        }
        await this._cleanupDeletedCustomerNetwork(customer, mappedRouterId);
        return { username: customer.username, deleted: true };
    }

    async _cleanupDeletedCustomerNetwork(customer, mappedRouterId) {
        const db = this.db;
        const customerId = customer.id;

        if (customer.phone) {
            try {
                const genieacs = require('./genieacs');
                const pppoeToUse = customer.pppoe_username || customer.username;
                const device = await genieacs.findDeviceByPPPoE(pppoeToUse);
                if (device) {
                    await genieacs.removeTagFromDevice(device._id, customer.phone);
                    console.log(`Removed phone tag ${customer.phone} from GenieACS device ${device._id}`);
                }
            } catch (genieacsError) {
                console.warn(`GenieACS cleanup skipped for ${customer.username}:`, genieacsError.message);
            }
        }

        try {
            const { deletePPPoEUser } = require('./mikrotik');
            const pppoeToUse = customer.pppoe_username || customer.username;
            if (pppoeToUse) {
                const shared = await new Promise((res) => {
                    db.get(
                        `SELECT id FROM customers WHERE id != ? AND (pppoe_username = ? OR username = ?) LIMIT 1`,
                        [customerId, pppoeToUse, pppoeToUse],
                        (e, row) => res(row || null)
                    );
                });
                if (shared) {
                    console.warn(`⚠️ Skip hapus PPPoE ${pppoeToUse}: masih dipakai customer id=${shared.id}`);
                } else {
                    await deletePPPoEUser(pppoeToUse);
                    console.log(`✅ Deleted PPPoE user ${pppoeToUse} for customer ${customer.username}`);
                }
            }
        } catch (pppoeError) {
            console.warn(`⚠️ PPPoE deletion failed or skipped for ${customer.username}:`, pppoeError.message);
        }

        try {
            const hasStatic =
                customer.connection_type === 'static_ip' ||
                ((customer.static_ip || customer.assigned_ip) && !String(customer.pppoe_username || '').trim());
            if (hasStatic) {
                const { removeStaticIPQueue } = require('./staticIPProvisioning');
                await removeStaticIPQueue(customer);
                if (mappedRouterId) {
                    const { syncPoolsForRouter } = require('./staticIpPoolSync');
                    await syncPoolsForRouter(mappedRouterId);
                }
            }
        } catch (staticErr) {
            console.warn(`Static IP cleanup skipped: ${staticErr.message}`);
        }
    }

    /**
     * Perbaiki hanya kasus Excel numeric: angka HP kehilangan awalan 0 (852… → 0852…).
     * String teks "8…", "08…", dan "62…" disimpan apa adanya agar 1 nomor bisa dipakai
     * untuk 2 langganan lewat awalan berbeda.
     */
    fixExcelStrippedPhoneForStorage(raw) {
        const wasNumber = raw != null && typeof raw === 'number' && Number.isFinite(raw);
        let digits;
        if (wasNumber) {
            digits = String(Math.trunc(raw));
        } else {
            digits = String(raw ?? '').replace(/\D/g, '');
        }
        if (!digits || digits.length < 9 || digits.length > 15) return '';
        // Hanya pulihkan leading 0 jika Excel menyimpan sebagai NUMBER (bukan teks "8…").
        if (wasNumber && /^8[1-9][0-9]{7,11}$/.test(digits)) return `0${digits}`;
        return digits;
    }

    /** Varian nomor untuk pencarian saja (tidak mengubah nilai tersimpan di DB). */
    getIndonesianPhoneLookupVariants(raw) {
        const digits = String(raw ?? '').replace(/\D/g, '');
        if (!digits) return [];
        const excelFixed = this.fixExcelStrippedPhoneForStorage(digits) || digits;
        const intl = digits.startsWith('62')
            ? digits
            : (digits.startsWith('0') ? `62${digits.slice(1)}` : (/^8[1-9]/.test(digits) ? `62${digits}` : digits));
        const local08 = intl.startsWith('62') ? `0${intl.slice(2)}` : (digits.startsWith('0') ? digits : `0${digits}`);
        const bareEight = intl.startsWith('62') ? intl.slice(2) : digits;
        return Array.from(new Set([digits, excelFixed, intl, local08, bareEight].filter(Boolean)));
    }

    // Helper function to calculate price with tax
    calculatePriceWithTax(price, taxRate) {
        const rate = Number(taxRate);
        if (!Number.isFinite(rate) || rate === 0) {
            return Math.round(Number(price) || 0);
        }
        const amount = Number(price) * (1 + rate / 100);
        return Math.round(amount); // Konsisten rounding untuk menghilangkan desimal
    }

    /** tax_rate dari SQLite sering berupa string — normalisasi sebelum default 11%. */
    resolvePackageTaxRate(packageData, defaultRate = 11) {
        if (!packageData || packageData.tax_rate === null || packageData.tax_rate === undefined || packageData.tax_rate === '') {
            return defaultRate;
        }
        const n = Number(packageData.tax_rate);
        if (!Number.isFinite(n) || n < 0) return defaultRate;
        return n;
    }

    /** Paket GRATIS / harga 0 — tidak dibuatkan tagihan (kolektor & dashboard tidak usah tampil). */
    isBillablePackage(packageData) {
        if (!packageData) return false;
        const price = Number(packageData.price);
        return Number.isFinite(price) && price > 0;
    }

    // Invoice Management
    async createInvoice(invoiceData) {
        const { hasTenantContext, getTenantId } = require('./platform/tenantContext');
        const { classifyBucket } = require('./customerStatus');
        // tenant_id invoice HARUS mengikuti pemilik customer/member (source of truth),
        // bukan hanya ALS — agar generate di tenant A tidak menstempel pelanggan tenant B.
        let ownerTenantId = null;
        if (invoiceData && invoiceData.customer_id) {
            const cust = await new Promise((resolve, reject) => {
                this.db.get(
                    'SELECT tenant_id, status, name, username FROM customers WHERE id = ?',
                    [invoiceData.customer_id],
                    (err, row) => (err ? reject(err) : resolve(row))
                );
            });
            if (!cust) {
                throw new Error(`Customer #${invoiceData.customer_id} tidak ditemukan`);
            }
            if (cust.tenant_id != null && Number.isFinite(Number(cust.tenant_id))) {
                ownerTenantId = parseInt(cust.tenant_id, 10);
            }
            if (!invoiceData.__master_sync) {
                await masterRecordGuard.assertCustomerWritable(this.db, invoiceData.customer_id);
            }
            // Isolir / nonaktif / register: tidak boleh dapat tagihan bulanan baru.
            // (kecuali force admin lewat allow_non_active_invoice)
            const invTypeEarly = String((invoiceData && invoiceData.invoice_type) || 'monthly').toLowerCase();
            const allowNonActive = Boolean(
                invoiceData && (invoiceData.allow_non_active_invoice || invoiceData.__master_sync)
            );
            if (!allowNonActive && (invTypeEarly === 'monthly' || invTypeEarly === '' || invTypeEarly === 'invoice')) {
                const bucket = classifyBucket(cust.status);
                if (bucket === 'isolir' || bucket === 'inactive') {
                    const label = bucket === 'isolir' ? 'isolir' : 'nonaktif';
                    throw new Error(
                        `Pelanggan ${cust.username || cust.name || '#' + invoiceData.customer_id} status ${label} — tagihan bulanan tidak dibuat`
                    );
                }
            }
        } else if (invoiceData && invoiceData.member_id) {
            const mem = await new Promise((resolve, reject) => {
                this.db.get(
                    'SELECT tenant_id, status, username, hotspot_username, name FROM members WHERE id = ?',
                    [invoiceData.member_id],
                    (err, row) => (err ? reject(err) : resolve(row))
                );
            });
            if (!mem) {
                throw new Error(`Member #${invoiceData.member_id} tidak ditemukan`);
            }
            if (mem.tenant_id != null && Number.isFinite(Number(mem.tenant_id))) {
                ownerTenantId = parseInt(mem.tenant_id, 10);
            }
            const invTypeEarly = String((invoiceData && invoiceData.invoice_type) || 'monthly').toLowerCase();
            const allowNonActive = Boolean(
                invoiceData && (invoiceData.allow_non_active_invoice || invoiceData.__master_sync)
            );
            if (!allowNonActive && (invTypeEarly === 'monthly' || invTypeEarly === '' || invTypeEarly === 'invoice')) {
                const st = String(mem.status || '').toLowerCase().trim();
                if (st && st !== 'active' && st !== 'aktif') {
                    throw new Error(
                        `Member ${mem.hotspot_username || mem.username || mem.name || '#' + invoiceData.member_id} status ${st} — tagihan bulanan tidak dibuat`
                    );
                }
            }
        }

        if (hasTenantContext() && ownerTenantId != null) {
            const ctxTenantId = Number(getTenantId());
            if (Number.isFinite(ctxTenantId) && ctxTenantId !== ownerTenantId) {
                throw new Error(
                    `Isolasi tenant: pelanggan/member milik tenant ${ownerTenantId}, bukan tenant ${ctxTenantId}`
                );
            }
        }

        const tenantIdForRow = ownerTenantId != null
            ? ownerTenantId
            : this._resolveTenantIdForInsert(invoiceData && invoiceData.tenant_id);

        return new Promise((resolve, reject) => {
            const { customer_id, member_id, package_id, amount, due_date, notes, base_amount, tax_rate, invoice_type = 'monthly', package_name, description } = invoiceData;
            const invType = String(invoice_type || 'monthly').toLowerCase();
            // Tagihan bulanan Rp0 (paket gratis) tidak boleh dibuat — merusak daftar kolektor "belum lunas"
            if (invType === 'monthly' && !(Number(amount) > 0)) {
                return reject(new Error('Paket gratis / nominal 0 tidak dibuatkan invoice'));
            }
            const invoice_number = this.generateInvoiceNumber();
            // Pakai waktu kalender app (Asia/Jakarta), bukan CURRENT_TIMESTAMP UTC —
            // agar strftime('%Y-%m', created_at) di Kelola Tenant tidak geser ke bulan lalu.
            // Bayar di muka boleh override created_at ke periode target.
            const { toLocalDateTimeString } = require('../utils/localDate');
            let createdAtLocal = toLocalDateTimeString(new Date());
            if (invoiceData && invoiceData.created_at) {
                const raw = String(invoiceData.created_at).trim();
                if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
                    createdAtLocal = raw.length >= 19 ? raw.slice(0, 19) : `${raw.slice(0, 10)} 12:00:00`;
                }
            }
            
            // Check if base_amount and tax_rate columns exist
            let sql, params;
            if (base_amount !== undefined && tax_rate !== undefined) {
                sql = `INSERT INTO invoices (customer_id, member_id, package_id, invoice_number, amount, base_amount, tax_rate, due_date, notes, invoice_type, package_name, description, tenant_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
                params = [customer_id || null, member_id || null, package_id, invoice_number, amount, base_amount, tax_rate, due_date, notes || null, invoice_type, package_name || null, description || null, tenantIdForRow, createdAtLocal];
            } else {
                sql = `INSERT INTO invoices (customer_id, member_id, package_id, invoice_number, amount, due_date, notes, invoice_type, package_name, description, tenant_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
                params = [customer_id || null, member_id || null, package_id, invoice_number, amount, due_date, notes || null, invoice_type, package_name || null, description || null, tenantIdForRow, createdAtLocal];
            }
            
            this.db.run(sql, params, function(err) {
                if (err) {
                    reject(err);
                } else {
                    const newId = this.lastID;
                    const cid = customer_id != null ? parseInt(String(customer_id), 10) : null;
                    const skipNotify = Boolean(
                        invoiceData && (invoiceData.__prepaid || invoiceData.skip_new_invoice_notify)
                    );
                    if (!skipNotify && Number.isFinite(cid) && cid > 0) {
                        const amtLbl =
                            amount != null
                                ? `Rp ${Number(amount).toLocaleString('id-ID')}`
                                : '';
                        setImmediate(() => {
                            try {
                                const cfn = require('./collectorFieldNotifications');
                                cfn.notifyNewInvoice(cid, newId, invoice_number, amtLbl);
                            } catch (_) {}
                        });
                    }
                    resolve({ id: newId, invoice_number, tenant_id: tenantIdForRow, ...invoiceData });
                }
            });
        });
    }

    async getInvoicesWithFilters(filters = {}, limit = null, offset = null) {
        const flags = await this._ensureBillingSchemaFlags();
        const { hasRenewalType, hasFixDate, hasCustomerId } = flags;
        const listMode = Boolean(filters.listMode);
        const { sql: filterSql, params: filterParams } = this._buildInvoiceListFilterSql(filters, flags);

        let selectClause = `SELECT i.*, COALESCE(c.username, m.hotspot_username, m.username) as username, COALESCE(c.name, m.name) as customer_name, COALESCE(c.phone, m.phone) as customer_phone`;
        if (hasCustomerId) selectClause += `, c.customer_id`;
        if (hasRenewalType) selectClause += `, c.renewal_type`;
        if (hasFixDate) selectClause += `, c.fix_date`;
        selectClause += `, p.name as package_name, p.speed as package_speed`;

        // Daftar lunas: urutkan tanggal bayar terbaru di atas (bukan created_at invoice)
        const orderBy = String(filters.status || '').toLowerCase() === 'paid'
            ? 'ORDER BY datetime(COALESCE(i.payment_date, i.created_at)) DESC, i.id DESC'
            : 'ORDER BY i.created_at DESC, i.id DESC';

        let sql = `
            ${selectClause}
            FROM invoices i
            LEFT JOIN customers c ON i.customer_id = c.id AND c.tenant_id = i.tenant_id
            LEFT JOIN members m ON i.member_id = m.id AND m.tenant_id = i.tenant_id
            LEFT JOIN packages p ON i.package_id = p.id
            WHERE 1=1 ${filterSql}
            ${orderBy}
        `;
        const params = [...filterParams];

        if (limit) {
            sql += ` LIMIT ?`;
            params.push(limit);
            if (offset) {
                sql += ` OFFSET ?`;
                params.push(offset);
            }
        }

        return new Promise((resolve, reject) => {
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                    return;
                }
                const processedRows = (rows || []).map((row) => {
                    const renewalType = hasRenewalType ? (row.renewal_type || 'renewal') : 'renewal';
                    const fixDate = hasFixDate ? row.fix_date : null;
                    let invoiceType = renewalType === 'fix_date'
                        ? `Fix Date (${fixDate || 'N/A'})`
                        : 'Renewal';
                    let nextDueDate = null;
                    if (!listMode && row.status === 'paid' && row.payment_date) {
                        try {
                            nextDueDate = this.calculateNextDueDate(
                                { renewal_type: renewalType, fix_date: fixDate },
                                row.due_date,
                                row.payment_date
                            );
                        } catch (_) { /* ignore */ }
                    }
                    return {
                        ...row,
                        renewal_type: renewalType,
                        fix_date: fixDate,
                        invoice_type: invoiceType,
                        next_due_date: nextDueDate
                    };
                });
                resolve(processedRows);
            });
        });
    }

    async getInvoicesCountWithFilters(filters = {}) {
        const flags = await this._ensureBillingSchemaFlags();
        const { sql: filterSql, params: filterParams } = this._buildInvoiceListFilterSql(filters, flags);
        const needCustomers = this._invoiceListNeedsCustomerJoin(filters);
        const needMembers = this._invoiceListNeedsMemberJoin(filters);
        const customerJoin = needCustomers
            ? `LEFT JOIN customers c ON i.customer_id = c.id AND c.tenant_id = i.tenant_id`
            : '';
        const memberJoin = needMembers
            ? `LEFT JOIN members m ON i.member_id = m.id AND m.tenant_id = i.tenant_id`
            : '';
        const sql = `
            SELECT COUNT(*) as count
            FROM invoices i
            ${customerJoin}
            ${memberJoin}
            WHERE 1=1 ${filterSql}
        `;
        return new Promise((resolve, reject) => {
            this.db.get(sql, filterParams, (err, row) => {
                if (err) reject(err);
                else resolve(Number(row && row.count) || 0);
            });
        });
    }

    async getInvoices(customerUsername = null, limit = null, offset = null) {
        // Tangkap konteks tenant SINKRON (hilang di dalam callback sqlite).
        const _t = this._tenantWhere('i');
        return new Promise((resolve, reject) => {
            // Check if renewal_type and fix_date columns exist
            this.db.all("PRAGMA table_info(customers)", (pragmaErr, customerColumns) => {
                if (pragmaErr) {
                    reject(pragmaErr);
                    return;
                }
                
                // Check if members table exists
                this.db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='members'", (memberTableErr, memberTables) => {
                    const hasMembersTable = memberTables && memberTables.length > 0;
                    
                    const hasRenewalType = customerColumns.some(col => col.name === 'renewal_type');
                    const hasFixDate = customerColumns.some(col => col.name === 'fix_date');
                    const hasCustomerId = customerColumns.some(col => col.name === 'customer_id');
                    
                    // Build SELECT clause based on column existence
                    let selectClause = `SELECT i.*, 
                        c.username, c.name as customer_name, c.phone as customer_phone,
                        m.hotspot_username as member_username, m.name as member_name, m.phone as member_phone, m.id as member_id_from_table`;
                    if (hasCustomerId) selectClause += `, c.customer_id`;
                    if (hasRenewalType) selectClause += `, c.renewal_type`;
                    if (hasFixDate) selectClause += `, c.fix_date`;
                    selectClause += `, 
                        COALESCE(p.name, mp.name) as package_name, 
                        COALESCE(p.speed, mp.speed) as package_speed`;
                    if (hasMembersTable) {
                        selectClause += `, mp.name as member_package_name`;
                    }
                    
                    let sql = `
                        ${selectClause}
                        FROM invoices i
                        LEFT JOIN customers c ON i.customer_id = c.id AND c.tenant_id = i.tenant_id
                        LEFT JOIN members m ON i.member_id = m.id AND m.tenant_id = i.tenant_id
                        LEFT JOIN packages p ON (i.customer_id IS NOT NULL AND i.package_id = p.id)
                    `;
                    if (hasMembersTable) {
                        sql += ` LEFT JOIN member_packages mp ON (i.member_id IS NOT NULL AND i.package_id = mp.id)`;
                    }
                    sql += ` WHERE 1=1`;
                    
                    const params = [];

                    if (_t.sql) { sql += _t.sql; params.push(..._t.params); }

                    if (customerUsername) {
                        sql += ` AND (c.username = ? OR m.hotspot_username = ?)`;
                        params.push(customerUsername, customerUsername);
                    }
                    
                    sql += ` ORDER BY i.created_at DESC`;
                    
                    if (limit) {
                        sql += ` LIMIT ?`;
                        params.push(limit);
                        
                        if (offset) {
                            sql += ` OFFSET ?`;
                            params.push(offset);
                        }
                    }
                    
                    this.db.all(sql, params, (err, rows) => {
                        if (err) {
                            reject(err);
                        } else {
                        // Tambahkan informasi tipe tagihan dan next due date berdasarkan renewal_type dan status
                        const currentDate = new Date();
                        const currentMonth = currentDate.getMonth();
                        const currentYear = currentDate.getFullYear();
                        
                        const processedRows = rows.map(row => {
                            let invoiceType = 'Renewal';
                            let nextDueDate = null;
                            
                            // Handle missing renewal_type column
                            const renewalType = hasRenewalType ? (row.renewal_type || 'renewal') : 'renewal';
                            const fixDate = hasFixDate ? row.fix_date : null;
                            
                            // Cek apakah invoice ini dari bulan berjalan saja
                            const invoiceDate = new Date(row.created_at);
                            const invoiceMonth = invoiceDate.getMonth();
                            const invoiceYear = invoiceDate.getFullYear();
                            
                            // Hanya hitung next due date untuk invoice bulan berjalan
                            const isCurrentMonthInvoice = (invoiceYear === currentYear && invoiceMonth === currentMonth);
                            
                            if (row.status === 'paid') {
                                // Untuk invoice yang sudah lunas, next due date berdasarkan fix date atau renewal
                                if (renewalType === 'fix_date') {
                                    // Fix date: next due date adalah tanggal fix_date di bulan berikutnya
                                    const nextMonth = new Date(currentYear, currentMonth + 1, fixDate || 15);
                                    nextDueDate = nextMonth;
                                } else {
                                    // Renewal: next due date berdasarkan tanggal pembayaran
                                    if (row.payment_date) {
                                        // Jika ada tanggal pembayaran, gunakan tanggal pembayaran + 1 bulan
                                        const paymentDate = new Date(row.payment_date);
                                        const currentDueDate = new Date(row.due_date);
                                        
                                        if (paymentDate <= currentDueDate) {
                                            // Bayar sebelum atau tepat jatuh tempo: tanggal tetap
                                            const nextDue = new Date(currentDueDate);
                                            nextDue.setMonth(nextDue.getMonth() + 1);
                                            nextDueDate = nextDue;
                                        } else {
                                        // Bayar setelah jatuh tempo: tanggal berubah sesuai tanggal bayar
                                        const nextDue = new Date(paymentDate);
                                        nextDue.setMonth(nextDue.getMonth() + 1);
                                        nextDueDate = nextDue;
                                    }
                                } else {
                                    // Fallback: 30 hari dari due_date jika tidak ada payment_date
                                    const currentDueDate = new Date(row.due_date);
                                    nextDueDate = new Date(currentDueDate.getTime() + (30 * 24 * 60 * 60 * 1000));
                                }
                            }
                            } else {
                                // Untuk invoice yang belum lunas atau terlambat, next due date mengikuti tanggal jatuh tempo
                                nextDueDate = new Date(row.due_date);
                            }
                            
                            // Determine if this is a member invoice
                            const isMemberInvoice = row.member_id !== null && row.member_id !== undefined;
                            const displayName = isMemberInvoice ? (row.member_name || row.member_username) : (row.customer_name || row.username);
                            const displayUsername = isMemberInvoice ? (row.member_username || row.member_id) : row.username;
                            const displayPhone = isMemberInvoice ? row.member_phone : row.customer_phone;
                            const displayPackageName = isMemberInvoice ? (row.member_package_name || row.package_name) : row.package_name;
                            
                            return {
                                ...row,
                                renewal_type: renewalType,
                                fix_date: fixDate,
                                invoice_type_display: invoiceType,
                                next_due_date: nextDueDate,
                                is_member: isMemberInvoice,
                                display_name: displayName,
                                display_username: displayUsername,
                                display_phone: displayPhone,
                                display_package_name: displayPackageName
                            };
                        });
                        resolve(processedRows);
                    }
                });
                });
            });
        });
    }

    /**
     * Tagihan pelanggan (portal) — filter customer_id, tidak hanya username.
     * Dipakai notifikasi agar tagihan baru selalu ikut pelanggan yang login.
     */
    async getInvoicesByCustomerId(customerId, limit = 80) {
        const cid = parseInt(customerId, 10);
        const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 80));
        if (!Number.isFinite(cid) || cid <= 0) {
            return [];
        }
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*,
                    c.username,
                    c.name AS customer_name,
                    c.phone AS customer_phone,
                    p.name AS package_name,
                    p.speed AS package_speed
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                LEFT JOIN packages p ON i.package_id = p.id
                WHERE c.id = ?
                ORDER BY datetime(i.created_at) DESC
                LIMIT ?
            `;
            this.db.all(sql, [cid, lim], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    /**
     * Tagihan untuk feed notifikasi portal: semua baris dengan customer_id ini,
     * plus tagihan member (member_id) bila username login = hotspot/username member (case-insensitive).
     */
    async getPortalFeedInvoices(customerId, username, limit = 160) {
        const cid = parseInt(customerId, 10);
        const lim = Math.min(250, Math.max(1, parseInt(limit, 10) || 160));
        if (!Number.isFinite(cid) || cid <= 0) {
            return [];
        }
        const uname = String(username || '').trim();

        return new Promise((resolve, reject) => {
            this.db.all(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='members'",
                (mErr, mtRows) => {
                    if (mErr) {
                        reject(mErr);
                        return;
                    }
                    const hasMembers = mtRows && mtRows.length > 0;
                    const pkgSel = hasMembers
                        ? 'COALESCE(p.name, mp.name) as package_name, COALESCE(p.speed, mp.speed) as package_speed'
                        : 'p.name as package_name, p.speed as package_speed';

                    let sql = `
                        SELECT i.*,
                            COALESCE(c.username, m.hotspot_username, m.username) as username,
                            COALESCE(c.name, m.name) as customer_name,
                            COALESCE(c.phone, m.phone) as customer_phone,
                            ${pkgSel}
                        FROM invoices i
                        LEFT JOIN customers c ON i.customer_id = c.id
                        LEFT JOIN members m ON i.member_id = m.id
                        LEFT JOIN packages p ON (i.customer_id IS NOT NULL AND i.package_id = p.id)
                    `;
                    const params = [];
                    if (hasMembers) {
                        sql += ' LEFT JOIN member_packages mp ON (i.member_id IS NOT NULL AND i.package_id = mp.id)';
                    }
                    sql += ' WHERE i.customer_id = ?';
                    params.push(cid);
                    if (uname && hasMembers) {
                        sql += ` OR (
                            i.member_id IS NOT NULL AND m.id IS NOT NULL AND (
                                LOWER(TRIM(COALESCE(m.hotspot_username,''))) = LOWER(?)
                                OR LOWER(TRIM(COALESCE(m.username,''))) = LOWER(?)
                            )
                        )`;
                        params.push(uname, uname);
                    }
                    sql += ' ORDER BY datetime(i.created_at) DESC LIMIT ?';
                    params.push(lim);

                    this.db.all(sql, params, (err, rows) => {
                        if (err) reject(err);
                        else resolve(rows || []);
                    });
                }
            );
        });
    }

    async getUnpaidInvoices() {
        const _t = this._tenantWhere('i');
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.username, c.name as customer_name, c.phone as customer_phone,
                       p.name as package_name, p.speed as package_speed
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                JOIN packages p ON i.package_id = p.id
                WHERE i.status = 'unpaid'${_t.sql}
                ORDER BY i.due_date ASC, i.created_at DESC
            `;

            this.db.all(sql, _t.params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    async getPaidInvoices() {
        const _t = this._tenantWhere('i');
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.username, c.name as customer_name, c.phone as customer_phone,
                       p.name as package_name, p.speed as package_speed,
                       pay.payment_date, pay.payment_method
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                JOIN packages p ON i.package_id = p.id
                LEFT JOIN payments pay ON i.id = pay.invoice_id
                WHERE i.status = 'paid'${_t.sql}
                ORDER BY i.payment_date DESC, i.created_at DESC
            `;

            this.db.all(sql, _t.params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    async getInvoicesCount(customerUsername = null) {
        return new Promise((resolve, reject) => {
            const currentDate = new Date();
            const currentMonth = currentDate.getMonth();
            const currentYear = currentDate.getFullYear();
            
            // Hitung tanggal awal bulan berjalan saja (kalender lokal, bukan UTC)
            const currentMonthStart = new Date(currentYear, currentMonth, 1);
            const currentMonthStartStr = this._toLocalDateString(currentMonthStart);
            
            let sql = 'SELECT COUNT(*) as count FROM invoices i WHERE DATE(i.created_at) >= ?';
            const params = [currentMonthStartStr];

            const _t = this._tenantWhere('i');
            if (_t.sql) { sql += _t.sql; params.push(..._t.params); }

            if (customerUsername) {
                sql += ' AND EXISTS (SELECT 1 FROM customers c WHERE c.id = i.customer_id AND c.username = ?)';
                params.push(customerUsername);
            }
            
            this.db.get(sql, params, (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row ? row.count : 0);
                }
            });
        });
    }

    async getInvoicesByCustomer(customerId) {
        return new Promise((resolve, reject) => {
            const _t = this._tenantWhere('i');
            const sql = `
                SELECT i.*, 
                       COALESCE(c.username, m.hotspot_username, m.username) as username,
                       COALESCE(c.name, m.name) as customer_name,
                       COALESCE(c.phone, m.phone) as customer_phone,
                       COALESCE(p.name, mp.name) as package_name,
                       COALESCE(p.speed, mp.speed) as package_speed
                FROM invoices i
                LEFT JOIN customers c ON i.customer_id = c.id
                LEFT JOIN members m ON i.member_id = m.id
                LEFT JOIN packages p ON (i.customer_id IS NOT NULL AND i.package_id = p.id)
                LEFT JOIN member_packages mp ON (i.member_id IS NOT NULL AND i.package_id = mp.id)
                WHERE (i.customer_id = ? OR i.member_id = ?)${_t.sql}
                ORDER BY i.created_at DESC
            `;
            
            this.db.all(sql, [customerId, customerId, ..._t.params], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    async getCustomersByPackage(packageId) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT c.*, p.name as package_name, p.price as package_price, p.speed as package_speed
                FROM customers c
                LEFT JOIN packages p ON c.package_id = p.id
                WHERE c.package_id = ?
                ORDER BY c.name ASC
            `;
            
            this.db.all(sql, [packageId], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getInvoicesByCustomerAndDateRange(customerUsername, startDate, endDate) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.username, c.name as customer_name, c.phone as customer_phone,
                       p.name as package_name, p.speed as package_speed
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                JOIN packages p ON i.package_id = p.id
                WHERE c.username = ? 
                AND i.created_at BETWEEN ? AND ?
                ORDER BY i.created_at DESC
            `;
            
            const params = [
                customerUsername,
                startDate.toISOString(),
                endDate.toISOString()
            ];
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    /** Rentang tanggal lokal YYYY-MM-DD untuk filter invoice bulan ini (hindari offset UTC). */
    _localMonthDateRange(year, monthIndex0) {
        const { localMonthDateRange } = require('../utils/localDate');
        return localMonthDateRange(year, monthIndex0);
    }

    _toLocalDateString(date) {
        const { toLocalDateString } = require('../utils/localDate');
        return toLocalDateString(date);
    }

    /** Ada invoice non-voucher pelanggan di bulan YYYY-MM (created_at ATAU due_date). */
    async customerHasMonthlyInvoiceInMonth(customerId, year, month) {
        const row = await this.getMonthlyInvoiceForCustomerMonth(customerId, year, month);
        return Boolean(row);
    }

    /** Ada invoice non-voucher member di bulan YYYY-MM (created_at ATAU due_date). */
    async memberHasMonthlyInvoiceInMonth(memberId, year, month) {
        const row = await this.getMonthlyInvoiceForMemberMonth(memberId, year, month);
        return Boolean(row);
    }

    /**
     * Invoice bulanan member untuk periode YYYY-MM (bukan cancelled/voucher).
     * Cocokkan via due_date atau created_at agar generate bulan depan tidak dobel.
     */
    async getMonthlyInvoiceForMemberMonth(memberId, year, month) {
        const ym = `${Number(year)}-${String(Number(month)).padStart(2, '0')}`;
        const _t = this._tenantWhere('i');
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.* FROM invoices i
                WHERE i.member_id = ?
                  AND (i.invoice_type IS NULL OR LOWER(TRIM(i.invoice_type)) != 'voucher')
                  AND LOWER(TRIM(COALESCE(i.status, ''))) NOT IN ('cancelled', 'canceled')
                  AND (
                      strftime('%Y-%m', i.due_date) = ?
                      OR strftime('%Y-%m', i.created_at) = ?
                  )
                  ${_t.sql}
                ORDER BY
                  CASE LOWER(TRIM(COALESCE(i.status, '')))
                    WHEN 'unpaid' THEN 0
                    WHEN 'overdue' THEN 0
                    WHEN 'paid' THEN 1
                    ELSE 2
                  END,
                  i.id DESC
                LIMIT 1
            `;
            this.db.get(sql, [memberId, ym, ym, ..._t.params], (err, row) => {
                if (err) reject(err);
                else resolve(row || null);
            });
        });
    }

    /** Semua customer_id yang sudah punya invoice bulanan di periode YYYY-MM. */
    async getDistinctCustomerIdsWithInvoicesInCalendarMonth(year, month) {
        const ym = `${Number(year)}-${String(Number(month)).padStart(2, '0')}`;
        const _t = this._tenantWhere('i');
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT DISTINCT i.customer_id AS customer_id
                FROM invoices i
                WHERE i.customer_id IS NOT NULL
                  AND (i.invoice_type IS NULL OR LOWER(TRIM(i.invoice_type)) != 'voucher')
                  AND LOWER(TRIM(COALESCE(i.status, ''))) NOT IN ('cancelled', 'canceled')
                  AND (
                      strftime('%Y-%m', i.due_date) = ?
                      OR strftime('%Y-%m', i.created_at) = ?
                  )
                  ${_t.sql}
            `;
            this.db.all(sql, [ym, ym, ..._t.params], (err, rows) => {
                if (err) reject(err);
                else {
                    const ids = new Set();
                    for (const r of rows || []) {
                        const id = parseInt(String(r.customer_id), 10);
                        if (Number.isFinite(id) && id > 0) ids.add(id);
                    }
                    resolve(ids);
                }
            });
        });
    }

    /** Semua member_id yang sudah punya invoice bulanan di periode YYYY-MM. */
    async getDistinctMemberIdsWithInvoicesInCalendarMonth(year, month) {
        const ym = `${Number(year)}-${String(Number(month)).padStart(2, '0')}`;
        const _t = this._tenantWhere('i');
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT DISTINCT i.member_id AS member_id
                FROM invoices i
                WHERE i.member_id IS NOT NULL
                  AND (i.invoice_type IS NULL OR LOWER(TRIM(i.invoice_type)) != 'voucher')
                  AND LOWER(TRIM(COALESCE(i.status, ''))) NOT IN ('cancelled', 'canceled')
                  AND (
                      strftime('%Y-%m', i.due_date) = ?
                      OR strftime('%Y-%m', i.created_at) = ?
                  )
                  ${_t.sql}
            `;
            this.db.all(sql, [ym, ym, ..._t.params], (err, rows) => {
                if (err) reject(err);
                else {
                    const ids = new Set();
                    for (const r of rows || []) {
                        const id = parseInt(String(r.member_id), 10);
                        if (Number.isFinite(id) && id > 0) ids.add(id);
                    }
                    resolve(ids);
                }
            });
        });
    }

    /**
     * Invoice bulanan pelanggan untuk periode YYYY-MM (bukan cancelled/voucher).
     * Cocokkan via due_date atau created_at agar bayar di muka tetap menutup generator.
     */
    async getMonthlyInvoiceForCustomerMonth(customerId, year, month) {
        const ym = `${Number(year)}-${String(Number(month)).padStart(2, '0')}`;
        const _t = this._tenantWhere('i');
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.* FROM invoices i
                WHERE i.customer_id = ?
                  AND (i.invoice_type IS NULL OR LOWER(TRIM(i.invoice_type)) != 'voucher')
                  AND LOWER(TRIM(COALESCE(i.status, ''))) NOT IN ('cancelled', 'canceled')
                  AND (
                      strftime('%Y-%m', i.due_date) = ?
                      OR strftime('%Y-%m', i.created_at) = ?
                  )
                  ${_t.sql}
                ORDER BY
                  CASE LOWER(TRIM(COALESCE(i.status, '')))
                    WHEN 'unpaid' THEN 0
                    WHEN 'overdue' THEN 0
                    WHEN 'paid' THEN 1
                    ELSE 2
                  END,
                  i.id DESC
                LIMIT 1
            `;
            this.db.get(sql, [customerId, ym, ym, ..._t.params], (err, row) => {
                if (err) reject(err);
                else resolve(row || null);
            });
        });
    }

    /**
     * Siapkan invoice untuk bayar di muka N bulan dari bulan kalender berjalan.
     * Bulan yang sudah paid dilewati; unpaid dipakai ulang; yang belum ada dibuat (created_at di periode tsb).
     * @returns {{ invoiceIds: number[], createdIds: number[], periods: {year,month,invoice_id,status}[] }}
     */
    async ensurePrepaidMonthlyInvoices(customerId, monthCount, opts = {}) {
        const cid = parseInt(customerId, 10);
        const months = Math.min(12, Math.max(1, parseInt(monthCount, 10) || 1));
        if (!Number.isFinite(cid) || cid <= 0) {
            throw new Error('Customer ID tidak valid untuk bayar di muka');
        }
        const customer = await this.getCustomerById(cid);
        if (!customer) throw new Error('Pelanggan tidak ditemukan');
        // Isolir / nonaktif: tidak boleh dapat tagihan bulanan baru.
        const { classifyBucket } = require('./customerStatus');
        const bucket = classifyBucket(customer.status);
        if (bucket === 'isolir' || bucket === 'inactive') {
            const label = bucket === 'isolir' ? 'isolir' : 'nonaktif';
            throw new Error(`Pelanggan ${label} tidak bisa ditagih`);
        }
        const packageData = customer.package_id
            ? await this.getPackageById(customer.package_id)
            : null;
        if (!packageData || !this.isBillablePackage(packageData)) {
            throw new Error('Paket pelanggan tidak bisa ditagih / gratis');
        }

        const { shiftPeriod } = require('./collectorIsolirLedger');
        const now = new Date();
        const startY = parseInt(opts.startYear, 10);
        const startM = parseInt(opts.startMonth, 10);
        let year = Number.isFinite(startY) ? startY : now.getFullYear();
        let month = Number.isFinite(startM) && startM >= 1 && startM <= 12
            ? startM
            : now.getMonth() + 1;

        const basePrice = Number(packageData.price) || 0;
        const taxRate = this.resolvePackageTaxRate(packageData);
        const amountWithTax = this.calculatePriceWithTax(basePrice, taxRate);
        const monthNames = [
            'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
            'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
        ];

        const invoiceIds = [];
        const createdIds = [];
        const periods = [];

        for (let i = 0; i < months; i++) {
            const period = i === 0 ? { year, month } : shiftPeriod(year, month, i);
            const existing = await this.getMonthlyInvoiceForCustomerMonth(
                cid,
                period.year,
                period.month
            );
            if (existing) {
                const st = String(existing.status || '').toLowerCase().trim();
                periods.push({
                    year: period.year,
                    month: period.month,
                    invoice_id: existing.id,
                    status: st
                });
                if (st === 'unpaid' || st === 'overdue') {
                    invoiceIds.push(Number(existing.id));
                }
                continue;
            }

            const billingDay = (() => {
                const v = parseInt(customer.billing_day, 10);
                if (Number.isFinite(v)) return Math.min(Math.max(v, 1), 28);
                return 15;
            })();
            const lastDay = new Date(period.year, period.month, 0).getDate();
            const day = Math.min(billingDay, lastDay);
            const dueDate = `${period.year}-${String(period.month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
            const createdAt = `${period.year}-${String(period.month).padStart(2, '0')}-01 12:00:00`;
            const label = `${monthNames[period.month - 1]} ${period.year}`;
            const inv = await this.createInvoice({
                customer_id: cid,
                package_id: customer.package_id,
                amount: amountWithTax,
                base_amount: basePrice,
                tax_rate: taxRate,
                due_date: dueDate,
                created_at: createdAt,
                notes: `Tagihan bulanan ${label} (bayar di muka kolektor)`,
                invoice_type: 'monthly',
                package_name: packageData.name,
                tenant_id: customer.tenant_id,
                allow_non_active_invoice: false,
                __prepaid: true
            });
            createdIds.push(Number(inv.id));
            invoiceIds.push(Number(inv.id));
            periods.push({
                year: period.year,
                month: period.month,
                invoice_id: inv.id,
                status: 'unpaid'
            });
        }

        return { invoiceIds, createdIds, periods, amount_per_month: Math.round(amountWithTax) };
    }

    /**
     * Pastikan ada invoice untuk satu bulan kalender (kolektor tap bulan di riwayat).
     * Sudah ada → kembalikan; belum → buat unpaid dengan due_date/created_at di periode tsb.
     */
    async ensureSingleMonthInvoice(customerId, year, month, opts = {}) {
        const cid = parseInt(customerId, 10);
        const y = parseInt(year, 10);
        const m = parseInt(month, 10);
        if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
        if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) {
            throw new Error('Periode bulan tidak valid');
        }
        const existing = await this.getMonthlyInvoiceForCustomerMonth(cid, y, m);
        if (existing) {
            return { invoice: existing, created: false };
        }
        const customer = await this.getCustomerById(cid);
        if (!customer) throw new Error('Pelanggan tidak ditemukan');
        // Isolir / nonaktif: tidak boleh dapat tagihan bulanan baru.
        const { classifyBucket } = require('./customerStatus');
        const bucket = classifyBucket(customer.status);
        if (bucket === 'isolir' || bucket === 'inactive') {
            const label = bucket === 'isolir' ? 'isolir' : 'nonaktif';
            throw new Error(`Pelanggan ${label} tidak bisa ditagih`);
        }
        const packageData = customer.package_id
            ? await this.getPackageById(customer.package_id)
            : null;
        if (!packageData || !this.isBillablePackage(packageData)) {
            throw new Error('Paket pelanggan tidak bisa ditagih / gratis');
        }
        const basePrice = Number(packageData.price) || 0;
        const taxRate = this.resolvePackageTaxRate(packageData);
        const amountWithTax = this.calculatePriceWithTax(basePrice, taxRate);
        const monthNames = [
            'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
            'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
        ];
        const billingDay = (() => {
            const v = parseInt(customer.billing_day, 10);
            if (Number.isFinite(v)) return Math.min(Math.max(v, 1), 28);
            return 15;
        })();
        const lastDay = new Date(y, m, 0).getDate();
        const day = Math.min(billingDay, lastDay);
        const dueDate = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const createdAt = `${y}-${String(m).padStart(2, '0')}-01 12:00:00`;
        const label = `${monthNames[m - 1]} ${y}`;
        const inv = await this.createInvoice({
            customer_id: cid,
            package_id: customer.package_id,
            amount: amountWithTax,
            base_amount: basePrice,
            tax_rate: taxRate,
            due_date: dueDate,
            created_at: createdAt,
            notes: `Tagihan bulanan ${label} (kolektor)`,
            invoice_type: 'monthly',
            package_name: packageData.name,
            tenant_id: customer.tenant_id,
            allow_non_active_invoice: false,
            __prepaid: true
        });
        const full = await this.getInvoiceById(inv.id);
        return { invoice: full || inv, created: true };
    }

    /**
     * Kalender tagihan kolektor: dari bulan berjalan sampai akhir tahun endYear (default 2027).
     */
    async getCollectorBillingCalendar(customerId, opts = {}) {
        const cid = parseInt(customerId, 10);
        if (!Number.isFinite(cid) || cid <= 0) throw new Error('Customer ID tidak valid');
        const now = new Date();
        const startYear = Number.isFinite(parseInt(opts.startYear, 10))
            ? parseInt(opts.startYear, 10)
            : now.getFullYear();
        const startMonth = Number.isFinite(parseInt(opts.startMonth, 10))
            ? Math.min(Math.max(parseInt(opts.startMonth, 10), 1), 12)
            : now.getMonth() + 1;
        const endYear = Number.isFinite(parseInt(opts.endYear, 10))
            ? parseInt(opts.endYear, 10)
            : 2027;
        if (endYear < startYear) {
            throw new Error('Rentang tahun kalender tidak valid');
        }
        const customer = await this.getCustomerById(cid);
        if (!customer) throw new Error('Pelanggan tidak ditemukan');
        const packageData = customer.package_id
            ? await this.getPackageById(customer.package_id)
            : null;
        let amountPerMonth = 0;
        if (packageData && this.isBillablePackage(packageData)) {
            const basePrice = Number(packageData.price) || 0;
            const taxRate = this.resolvePackageTaxRate(packageData);
            amountPerMonth = Math.round(this.calculatePriceWithTax(basePrice, taxRate));
        }
        const monthNames = [
            'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
            'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
        ];
        const months = [];
        for (let y = startYear; y <= endYear; y++) {
            const mFrom = y === startYear ? startMonth : 1;
            const mTo = y === endYear ? 12 : 12;
            for (let m = mFrom; m <= mTo; m++) {
                const inv = await this.getMonthlyInvoiceForCustomerMonth(cid, y, m);
                const st = inv
                    ? String(inv.status || '')
                          .toLowerCase()
                          .trim()
                    : 'none';
                const paid = st === 'paid';
                months.push({
                    year: y,
                    month: m,
                    label: `${monthNames[m - 1]} ${y}`,
                    invoice_id: inv ? inv.id : null,
                    invoice_number: inv ? inv.invoice_number || null : null,
                    due_date: inv ? inv.due_date || null : null,
                    amount: inv ? Math.round(parseFloat(inv.amount) || 0) : amountPerMonth,
                    status: st,
                    paid,
                    package_name: inv
                        ? inv.package_name || (packageData && packageData.name) || null
                        : (packageData && packageData.name) || null
                });
            }
        }
        return {
            start_year: startYear,
            start_month: startMonth,
            end_year: endYear,
            year: startYear,
            amount_per_month: amountPerMonth,
            package_name: (packageData && packageData.name) || null,
            months
        };
    }

    /**
     * Nonaktif = tidak ada tagihan sama sekali (kolektor).
     * Batalkan semua invoice unpaid pelanggan; histori paid tetap di DB untuk akuntansi.
     */
    async cancelUnpaidInvoicesForCustomer(customerId, reason = 'Nonaktif — tagihan dibatalkan') {
        const cid = parseInt(customerId, 10);
        if (!Number.isFinite(cid) || cid <= 0) return { cancelled: 0 };
        const note = String(reason || 'Nonaktif — tagihan dibatalkan').trim().slice(0, 400);
        return new Promise((resolve, reject) => {
            this.db.run(
                `UPDATE invoices
                 SET status = 'cancelled',
                     notes = CASE
                         WHEN notes IS NULL OR TRIM(notes) = '' THEN ?
                         ELSE notes || ' | ' || ?
                     END
                 WHERE customer_id = ?
                   AND LOWER(TRIM(COALESCE(status, ''))) IN ('unpaid', 'overdue')`,
                [note, note, cid],
                function (err) {
                    if (err) return reject(err);
                    const n = this.changes || 0;
                    if (n > 0) {
                        logger.info(
                            `[BILLING] cancelUnpaidInvoicesForCustomer #${cid}: cancelled=${n}`
                        );
                    }
                    resolve({ cancelled: n });
                }
            );
        });
    }

    /** Bersihkan sisa tagihan unpaid untuk semua pelanggan Nonaktif di tenant. */
    async cancelUnpaidInvoicesForInactiveCustomers(tenantId, reason = 'Nonaktif — tagihan dibatalkan') {
        const tid = parseInt(tenantId, 10);
        if (!Number.isFinite(tid) || tid <= 0) return { cancelled: 0 };
        const note = String(reason || 'Nonaktif — tagihan dibatalkan').trim().slice(0, 400);
        return new Promise((resolve, reject) => {
            this.db.run(
                `UPDATE invoices
                 SET status = 'cancelled',
                     notes = CASE
                         WHEN notes IS NULL OR TRIM(notes) = '' THEN ?
                         ELSE notes || ' | ' || ?
                     END
                 WHERE LOWER(TRIM(COALESCE(status, ''))) IN ('unpaid', 'overdue')
                   AND customer_id IN (
                       SELECT id FROM customers
                       WHERE tenant_id = ?
                         AND LOWER(TRIM(COALESCE(status, ''))) IN ('inactive', 'nonaktif')
                   )`,
                [note, note, tid],
                function (err) {
                    if (err) return reject(err);
                    const n = this.changes || 0;
                    if (n > 0) {
                        logger.info(
                            `[BILLING] cancelUnpaidInvoicesForInactiveCustomers tenant=${tid}: cancelled=${n}`
                        );
                    }
                    resolve({ cancelled: n });
                }
            );
        });
    }

    /** Bulan terakhir yang punya invoice tagihan (default ringkasan jika bulan berjalan masih kosong). */
    async getLatestInvoiceActivityMonth(options = {}) {
        const _tId = (options.tenantId != null)
            ? options.tenantId
            : (hasTenantContext() ? getTenantId() : null);
        let sql = `
            SELECT
                CAST(strftime('%Y', i.created_at) AS INTEGER) AS y,
                CAST(strftime('%m', i.created_at) AS INTEGER) AS m,
                COUNT(*) AS c
            FROM invoices i
            WHERE i.status IN ('paid', 'unpaid')
        `;
        const params = [];
        if (_tId != null) {
            sql += ' AND i.tenant_id = ?';
            params.push(_tId);
        }
        sql += ` GROUP BY y, m ORDER BY y DESC, m DESC LIMIT 1`;
        return new Promise((resolve, reject) => {
            this.db.get(sql, params, (err, row) => {
                if (err) reject(err);
                else if (!row || !row.y || !row.m) resolve(null);
                else resolve({ year: Number(row.y), month: Number(row.m), count: Number(row.c) || 0 });
            });
        });
    }

    /** Pelanggan aktif — tanpa JOIN berat / RADIUS (untuk bulk auto invoice). WAJIB ter-scope tenant. */
    async getActiveCustomersForInvoiceGeneration() {
        const _t = this._tenantWhere();
        if (!_t.sql) {
            throw new Error(
                'getActiveCustomersForInvoiceGeneration membutuhkan konteks tenant (hindari generate lintas-tenant)'
            );
        }
        return new Promise((resolve, reject) => {
            // Kecualikan paket gratis (price <= 0) — tidak perlu tagihan
            // _tenantWhere() tanpa alias → " AND tenant_id = ?" ; remap ke c.tenant_id
            const tenantSql = _t.sql
                ? _t.sql.replace(/(\s+)tenant_id(\s*=)/g, '$1c.tenant_id$2')
                : '';
            // Hanya status aktif — isolir / suspended / inactive / register tidak boleh dapat tagihan.
            const sql = `
                SELECT c.id, c.username, c.status, c.package_id, c.billing_day, c.renewal_type, c.fix_date, c.tenant_id
                FROM customers c
                INNER JOIN packages p ON p.id = c.package_id AND CAST(p.price AS REAL) > 0
                WHERE LOWER(TRIM(COALESCE(c.status, ''))) IN ('active', 'aktif')
                  AND c.package_id IS NOT NULL
                  AND IFNULL(c.master_origin, '') != 'copied'${tenantSql}
                ORDER BY c.id ASC
            `;
            this.db.all(sql, [..._t.params], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    /** Satu query untuk cek duplikat bulanan — hindari N× getInvoicesByCustomerAndDateRange saat bulk generate */
    async getDistinctCustomerUsernamesWithInvoicesBetween(startDate, endDate) {
        const _t = this._tenantWhere('i');
        const startStr = this._toLocalDateString(startDate);
        const endStr = this._toLocalDateString(endDate);
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT DISTINCT c.username
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id AND c.tenant_id = i.tenant_id
                WHERE DATE(i.created_at) >= DATE(?) AND DATE(i.created_at) <= DATE(?)${_t.sql}
            `;
            this.db.all(sql, [startStr, endStr, ..._t.params], (err, rows) => {
                if (err) reject(err);
                else resolve(new Set((rows || []).map((r) => r.username).filter(Boolean)));
            });
        });
    }

    /** Cek duplikat bulanan per customer_id (lebih akurat dari username). */
    async getDistinctCustomerIdsWithInvoicesBetween(startDate, endDate) {
        const _t = this._tenantWhere('i');
        const startStr = this._toLocalDateString(startDate);
        const endStr = this._toLocalDateString(endDate);
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT DISTINCT i.customer_id AS customer_id
                FROM invoices i
                WHERE i.customer_id IS NOT NULL
                  AND DATE(i.created_at) >= DATE(?) AND DATE(i.created_at) <= DATE(?)${_t.sql}
            `;
            this.db.all(sql, [startStr, endStr, ..._t.params], (err, rows) => {
                if (err) reject(err);
                else {
                    const ids = new Set();
                    for (const r of rows || []) {
                        const id = parseInt(String(r.customer_id), 10);
                        if (Number.isFinite(id) && id > 0) ids.add(id);
                    }
                    resolve(ids);
                }
            });
        });
    }

    /** Kunci yang dipakai scheduler member (hotspot_username || username) jika ada invoice di rentang tanggal */
    async getMemberIdentityKeysWithInvoicesBetween(startDate, endDate) {
        const _t = this._tenantWhere('i');
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT m.hotspot_username, m.username
                FROM invoices i
                JOIN members m ON i.member_id = m.id AND m.tenant_id = i.tenant_id
                WHERE DATE(i.created_at) >= DATE(?) AND DATE(i.created_at) <= DATE(?)${_t.sql}
            `;
            const startStr = this._toLocalDateString(startDate);
            const endStr = this._toLocalDateString(endDate);
            this.db.all(sql, [startStr, endStr, ..._t.params], (err, rows) => {
                if (err) {
                    reject(err);
                    return;
                }
                const keys = new Set();
                for (const r of rows || []) {
                    const u = r.hotspot_username != null && String(r.hotspot_username).trim()
                        ? String(r.hotspot_username).trim()
                        : '';
                    const n = r.username != null && String(r.username).trim()
                        ? String(r.username).trim()
                        : '';
                    if (u) keys.add(u);
                    if (n) keys.add(n);
                }
                resolve(keys);
            });
        });
    }

    /** Packages untuk cache id → row (bulk generate). Tidak difilter tenant:
     * pelanggan tenant A bisa mereferensi package_id historis lintas-tenant;
     * isolasi tetap di seleksi pelanggan / createInvoice. */
    async getAllPackagesByIdMap() {
        return new Promise((resolve, reject) => {
            this.db.all('SELECT * FROM packages', [], (err, rows) => {
                if (err) reject(err);
                else resolve(new Map((rows || []).map((p) => [p.id, p])));
            });
        });
    }

    async getInvoiceById(id) {
        // Tangkap konteks tenant SINKRON (hilang di dalam callback sqlite).
        const _t = this._tenantWhere('i');
        return new Promise((resolve, reject) => {
            // Check if members table exists
            this.db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='members'", (memberTableErr, memberTables) => {
                const hasMembersTable = memberTables && memberTables.length > 0;
                
                let sql = `
                    SELECT i.*, 
                        c.username as customer_username, c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
                        c.status as customer_status, c.master_origin as customer_master_origin, c.source_tenant_name,
                        m.hotspot_username as member_username, m.name as member_name, m.phone as member_phone, m.address as member_address,
                        COALESCE(p.name, mp.name) as package_name, 
                        COALESCE(p.speed, mp.speed) as package_speed
                    FROM invoices i
                    LEFT JOIN customers c ON i.customer_id = c.id AND c.tenant_id = i.tenant_id
                    LEFT JOIN members m ON i.member_id = m.id AND m.tenant_id = i.tenant_id
                    LEFT JOIN packages p ON (i.customer_id IS NOT NULL AND i.package_id = p.id)
                `;
                if (hasMembersTable) {
                    sql += ` LEFT JOIN member_packages mp ON (i.member_id IS NOT NULL AND i.package_id = mp.id)`;
                }
                sql += ` WHERE i.id = ?${_t.sql}`;

                this.db.get(sql, [id, ..._t.params], (err, row) => {
                    if (err) {
                        reject(err);
                    } else {
                        if (!row) {
                            resolve(null);
                            return;
                        }
                        
                        // Determine if this is a member invoice
                        const isMemberInvoice = row.member_id !== null && row.member_id !== undefined;
                        if (isMemberInvoice) {
                            row.customer_username = row.member_username;
                            row.customer_name = row.member_name;
                            row.customer_phone = row.member_phone;
                            row.customer_address = row.member_address;
                            row.is_member = true;
                        } else {
                            row.is_member = false;
                        }
                        
                        // Check if this is a voucher invoice by looking at invoice_number pattern
                        if (row && row.invoice_number && row.invoice_number.includes('INV-VCR-')) {
                            // Extract voucher package name from notes field
                            // Format: "Voucher Hotspot 10rb - 5 Hari x1"
                            const notes = row.notes || '';
                            const voucherMatch = notes.match(/Voucher Hotspot (.+?) x\d+/);
                            if (voucherMatch) {
                                row.package_name = voucherMatch[1]; // e.g., "10rb - 5 Hari"
                            }
                        }
                        resolve(row);
                    }
                });
            });
        });
    }

    async updateInvoiceStatus(id, status, paymentMethod = null) {
        return new Promise(async (resolve, reject) => {
            try {
                await masterRecordGuard.assertInvoiceWritable(this.db, id);
                let prevInv = null;
                try {
                    prevInv = await this.getInvoiceById(id);
                } catch (_) {
                    prevInv = null;
                }
                const wasUnpaid = prevInv && String(prevInv.status || '').toLowerCase() !== 'paid';
                const paymentDate = status === 'paid' ? new Date().toISOString() : null;
                const sql = `UPDATE invoices SET status = ?, payment_date = ?, payment_method = ? WHERE id = ?`;
                
                this.db.run(sql, [status, paymentDate, paymentMethod, id], async (err) => {
                    if (err) {
                        reject(err);
                        return;
                    }

                    if (status === 'paid' && paymentDate && wasUnpaid && prevInv && prevInv.customer_id) {
                        setImmediate(() => {
                            try {
                                const cfn = require('./collectorFieldNotifications');
                                cfn.notifyInvoicePaid(
                                    Number(prevInv.customer_id),
                                    id,
                                    prevInv.invoice_number,
                                    Number(prevInv.amount) || 0
                                );
                            } catch (_) {}
                        });
                    }
                    
                    // If invoice is marked as paid, sync billing date for renewal customers and restore service if needed
                    if (status === 'paid' && paymentDate) {
                        try {
                            // Get invoice and customer data
                            const invoiceData = await this.getInvoiceById(id);
                            if (invoiceData) {
                                const customer = await this.getCustomerById(invoiceData.customer_id);
                                if (customer) {
                                    // Sync billing date for renewal customers
                                    if (customer.renewal_type === 'renewal') {
                                        // Calculate next due date
                                        const nextDueDate = this.calculateNextDueDate(
                                            customer, 
                                            invoiceData.due_date, 
                                            paymentDate
                                        );
                                        
                                        // Sync billing date
                                        const syncResult = await this.syncBillingDateForRenewal(
                                            customer.id, 
                                            nextDueDate
                                        );
                                        
                                        console.log(`[BILLING] Billing date synced for ${customer.name}:`, syncResult);
                                    }
                                    
                                    // Check if customer is suspended and restore service if no unpaid invoices
                                    const { shouldAutoRestoreCustomer } = require('../utils/customerSuspendReason');
                                    if (shouldAutoRestoreCustomer(customer)) {
                                        try {
                                            const customerInvoices = await this.getInvoicesByCustomer(customer.id);
                                            const unpaidInvoices = customerInvoices.filter(i => i.status === 'unpaid');
                                            
                                            if (unpaidInvoices.length === 0) {
                                                console.log(`[BILLING] Auto-restoring service for customer ${customer.name} - no unpaid invoices`);
                                                const serviceSuspension = require('./serviceSuspension');
                                                const restoreResult = await serviceSuspension.restoreCustomerService(
                                                    customer, 
                                                    `Payment via ${paymentMethod || 'online'} - Invoice ${invoiceData.invoice_number}`
                                                );
                                                
                                                if (restoreResult.success) {
                                                    console.log(`[BILLING] Customer ${customer.name} service successfully restored`);
                                                } else {
                                                    console.error(`[BILLING] Failed to restore customer ${customer.name}:`, restoreResult);
                                                }
                                            } else {
                                                console.log(`[BILLING] Customer ${customer.name} still has ${unpaidInvoices.length} unpaid invoices - keeping suspended`);
                                            }
                                        } catch (restoreError) {
                                            console.error(`[BILLING] Error restoring customer service:`, restoreError);
                                        }
                                    }
                                }
                            }
                        } catch (syncError) {
                            console.error('[BILLING] Error syncing billing date:', syncError);
                            // Don't reject the main operation if sync fails
                        }
                    }
                    
                    resolve({ id, status, payment_date: paymentDate, payment_method: paymentMethod });
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    async updateInvoice(id, invoiceData) {
        await masterRecordGuard.assertInvoiceWritable(this.db, id);
        return new Promise((resolve, reject) => {
            const { customer_id, package_id, amount, due_date, notes } = invoiceData;
            const sql = `UPDATE invoices SET customer_id = ?, package_id = ?, amount = ?, due_date = ?, notes = ? WHERE id = ?`;
            
            // Use arrow function to preserve class context (this)
            this.db.run(sql, [customer_id, package_id, amount, due_date, notes, id], (err) => {
                if (err) {
                    reject(err);
                } else {
                    // Get the updated invoice
                    this.getInvoiceById(id).then(resolve).catch(reject);
                }
            });
        });
    }

    async deleteInvoice(id) {
        return new Promise((resolve, reject) => {
            // First get the invoice details before deleting
            this.getInvoiceById(id).then(async (invoice) => {
                if (!invoice) {
                    reject(new Error('Invoice not found'));
                    return;
                }
                try {
                    await masterRecordGuard.assertInvoiceWritable(this.db, id);
                } catch (guardErr) {
                    reject(guardErr);
                    return;
                }

                // Start a transaction to ensure all deletions succeed or fail together
                this.db.serialize(() => {
                    this.db.run('BEGIN TRANSACTION');
                    
                    // Delete related records first to avoid foreign key constraint violations
                    // Use a more robust approach with Promise-based deletion
                    // Note: activity_logs doesn't have invoice_id column, so we skip it
                    const deleteQueries = [
                        { query: 'DELETE FROM payments WHERE invoice_id = ?', name: 'payments' },
                        { query: 'DELETE FROM payment_gateway_transactions WHERE invoice_id = ?', name: 'payment_gateway_transactions' },
                        { query: 'DELETE FROM technician_activities WHERE invoice_id = ?', name: 'technician_activities' },
                        { query: 'DELETE FROM agent_monthly_payments WHERE invoice_id = ?', name: 'agent_monthly_payments' },
                        { query: 'DELETE FROM agent_payments WHERE invoice_id = ?', name: 'agent_payments' },
                        { query: 'DELETE FROM collector_payments WHERE invoice_id = ?', name: 'collector_payments' }
                        // activity_logs doesn't have invoice_id column, so we don't delete from it
                    ];
                    
                    let completedQueries = 0;
                    let hasError = false;
                    const errors = [];
                    
                    deleteQueries.forEach((queryObj, index) => {
                        // Check if table exists before trying to delete
                        this.db.run(queryObj.query, [id], function(err) {
                            if (err) {
                                // Ignore "no such table" and "no such column" errors, but log others
                                const ignorableErrors = ['no such table', 'no such column'];
                                const isIgnorable = ignorableErrors.some(errorType => 
                                    err.message.toLowerCase().includes(errorType)
                                );
                                
                                if (!isIgnorable) {
                                    console.error(`Error deleting from ${queryObj.name}:`, err.message);
                                    errors.push(`${queryObj.name}: ${err.message}`);
                                    hasError = true;
                                } else {
                                    // Log but don't fail for ignorable errors
                                    logger.debug(`Skipping deletion from ${queryObj.name}: ${err.message}`);
                                }
                            }
                            
                            completedQueries++;
                            if (completedQueries === deleteQueries.length) {
                                if (hasError) {
                                    this.db.run('ROLLBACK', (rollbackErr) => {
                                        if (rollbackErr) {
                                            console.error('Error rolling back transaction:', rollbackErr.message);
                                        }
                                        reject(new Error(`Failed to delete related records: ${errors.join('; ')}`));
                                    });
                                } else {
                                    // Now delete the invoice itself
                                    this.db.run('DELETE FROM invoices WHERE id = ?', [id], function(err) {
                                        if (err) {
                                            this.db.run('ROLLBACK', (rollbackErr) => {
                                                if (rollbackErr) {
                                                    console.error('Error rolling back transaction:', rollbackErr.message);
                                                }
                                            });
                                            reject(err);
                                        } else {
                                            this.db.run('COMMIT', (commitErr) => {
                                                if (commitErr) {
                                                    console.error('Error committing transaction:', commitErr.message);
                                                    reject(commitErr);
                                                } else {
                                                    console.log(`✅ Successfully deleted invoice ${invoice.invoice_number} (ID: ${id})`);
                                                    resolve(invoice);
                                                }
                                            });
                                        }
                                    }.bind(this));
                                }
                            }
                        }.bind(this));
                    });
                });
            }).catch(reject);
        });
    }

    // Payment Management
    async recordPayment(paymentData) {
        const { hasTenantContext } = require('./platform/tenantContext');
        if (paymentData && paymentData.invoice_id && !paymentData.__master_sync) {
            await masterRecordGuard.assertInvoiceWritable(this.db, paymentData.invoice_id);
        }
        let tenantIdForRow = this._resolveTenantIdForInsert(paymentData && paymentData.tenant_id);
        // Fallback: wariskan tenant dari invoice bila tanpa konteks ALS.
        if (
            !hasTenantContext() &&
            (paymentData == null || paymentData.tenant_id == null) &&
            paymentData &&
            paymentData.invoice_id
        ) {
            try {
                const inv = await new Promise((resolve, reject) => {
                    this.db.get(
                        'SELECT tenant_id FROM invoices WHERE id = ?',
                        [paymentData.invoice_id],
                        (err, row) => (err ? reject(err) : resolve(row))
                    );
                });
                if (inv && inv.tenant_id != null && Number.isFinite(Number(inv.tenant_id))) {
                    tenantIdForRow = parseInt(inv.tenant_id, 10);
                }
            } catch (_) { /* keep default */ }
        }

        return new Promise(async (resolve, reject) => {
            try {
                await this._ensurePaymentsDiscountColumn();
                const { invoice_id, amount, payment_method, reference_number, notes, payment_date, discount_amount } =
                    paymentData;
                const disc = Math.max(0, Number(discount_amount) || 0);
                let sql = `INSERT INTO payments (invoice_id, amount, payment_method, reference_number, notes, discount_amount, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?)`;
                let params = [invoice_id, amount, payment_method, reference_number, notes, disc, tenantIdForRow];

                if (payment_date) {
                    sql = `INSERT INTO payments (invoice_id, amount, payment_method, reference_number, notes, payment_date, discount_amount, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
                    params = [invoice_id, amount, payment_method, reference_number, notes, payment_date, disc, tenantIdForRow];
                }

                this.db.run(sql, params, function(err) {
                    if (err) {
                        reject(err);
                    } else {
                        resolve({ 
                            success: true, 
                            id: this.lastID,
                            tenant_id: tenantIdForRow,
                            ...paymentData 
                        });
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    async recordCollectorPayment(paymentData) {
        if (paymentData && paymentData.invoice_id) {
            await masterRecordGuard.assertInvoiceWritable(this.db, paymentData.invoice_id);
        }
        await this._ensurePaymentsDiscountColumn();
        await this._ensureCollectorPaymentColumns();
        await this._migrateCollectorCommissionExpenseCategory();
        const {
            invoice_id,
            amount,
            payment_method,
            reference_number,
            notes,
            collector_id,
            commission_amount,
            discount_amount: discountAmountRaw
        } = paymentData;
        const discIns = Math.max(0, Number(discountAmountRaw) || 0);
        // Tenant harus ikut invoice (bukan default 1). ALS sering hilang di callback sqlite mobile.
        let tenantIdForRow = this._resolveTenantIdForInsert(paymentData && paymentData.tenant_id);
        if (invoice_id) {
            try {
                const inv = await new Promise((resolve, reject) => {
                    this.db.get(
                        'SELECT tenant_id FROM invoices WHERE id = ?',
                        [invoice_id],
                        (err, row) => (err ? reject(err) : resolve(row))
                    );
                });
                if (inv && inv.tenant_id != null && Number.isFinite(Number(inv.tenant_id))) {
                    tenantIdForRow = parseInt(inv.tenant_id, 10);
                }
            } catch (_) { /* keep fallback */ }
        }
        if (
            (tenantIdForRow == null || tenantIdForRow === 1) &&
            collector_id
        ) {
            try {
                const col = await new Promise((resolve, reject) => {
                    this.db.get(
                        'SELECT tenant_id FROM collectors WHERE id = ?',
                        [collector_id],
                        (err, row) => (err ? reject(err) : resolve(row))
                    );
                });
                if (col && col.tenant_id != null && Number.isFinite(Number(col.tenant_id)) && Number(col.tenant_id) > 0) {
                    tenantIdForRow = parseInt(col.tenant_id, 10);
                }
            } catch (_) { /* keep fallback */ }
        }
        const self = this;
        return new Promise((resolve, reject) => {
            // Set database timeout and WAL mode for better concurrency
            this.db.run('PRAGMA busy_timeout=30000', (err) => {
                if (err) {
                    reject(err);
                    return;
                }
                
                self.db.run('PRAGMA journal_mode=WAL', (err) => {
                    if (err) {
                        reject(err);
                        return;
                    }
                    
                    // Mulai transaction untuk operasi kompleks
                    self.db.run('BEGIN IMMEDIATE TRANSACTION', (err) => {
                        if (err) {
                            reject(err);
                            return;
                        }
                        
                        // Insert payment (transfer: remittance_status tetap pending/null;
                        // kewajiban setoran dihitung hanya tunai lewat paymentEligibleForCollectorRemittance)
                        const sql = `INSERT INTO payments (
                            invoice_id, amount, payment_method, reference_number, notes, 
                            collector_id, commission_amount, payment_type, discount_amount, tenant_id
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'collector', ?, ?)`;
                        
                        self.db.run(sql, [
                            invoice_id, amount, payment_method, reference_number, notes,
                            collector_id, commission_amount || 0,
                            discIns,
                            tenantIdForRow
                        ], function(err) {
                            if (err) {
                                self.db.run('ROLLBACK', (rollbackErr) => {
                                    if (rollbackErr) console.error('Rollback error:', rollbackErr.message);
                                    reject(err);
                                });
                                return;
                            }
                            
                            const paymentId = this.lastID;
                            
                            // Jika ada komisi, catat sebagai expense
                            if (commission_amount && commission_amount > 0) {
                                // Get collector name untuk deskripsi
                                self.db.get('SELECT name FROM collectors WHERE id = ?', [collector_id], (err, collector) => {
                                    if (err) {
                                        self.db.run('ROLLBACK', (rollbackErr) => {
                                            if (rollbackErr) console.error('Rollback error:', rollbackErr.message);
                                            reject(err);
                                        });
                                        return;
                                    }
                                    
                                    const collectorName = collector ? collector.name : 'Unknown Collector';
                                    
                                    // Insert commission as expense
                                    const expenseSql = `INSERT INTO expenses (
                                        description, amount, category, expense_date, 
                                        payment_method, notes, tenant_id
                                    ) VALUES (?, ?, ?, DATE('now'), ?, ?, ?)`;
                                    
                                    self.db.run(expenseSql, [
                                        `Komisi Kolektor - ${collectorName}`,
                                        commission_amount,
                                        COLLECTOR_COMMISSION_EXPENSE_CATEGORY,
                                        'Transfer Bank', // Default payment method for commission
                                        `Komisi ${commission_amount}% dari pembayaran invoice ${invoice_id} via kolektor ${collectorName}`,
                                        tenantIdForRow
                                    ], function(err) {
                                        if (err) {
                                            self.db.run('ROLLBACK', (rollbackErr) => {
                                                if (rollbackErr) console.error('Rollback error:', rollbackErr.message);
                                                reject(err);
                                            });
                                            return;
                                        }
                                        
                                        // Commit transaction
                                        self.db.run('COMMIT', (err) => {
                                            if (err) {
                                                reject(err);
                                            } else {
                                                resolve({ 
                                                    success: true, 
                                                    id: paymentId, 
                                                    expenseId: this.lastID,
                                                    commissionRecorded: true,
                                                    tenant_id: tenantIdForRow,
                                                    ...paymentData 
                                                });
                                            }
                                        });
                                    });
                                });
                            } else {
                                // Commit transaction tanpa expense
                                self.db.run('COMMIT', (err) => {
                                    if (err) {
                                        reject(err);
                                    } else {
                                        resolve({ 
                                            success: true, 
                                            id: paymentId, 
                                            commissionRecorded: false,
                                            tenant_id: tenantIdForRow,
                                            ...paymentData 
                                        });
                                    }
                                });
                            }
                        });
                    });
                });
            });
        });
    }

    isCollectorTransferPaymentMethod(method) {
        return isCollectorTransferPaymentMethod(method);
    }

    /** Pembayaran kolektor aktif untuk tagihan (cegah lunas ganda). */
    async getCollectorPaymentForInvoice(invoiceId, collectorId) {
        await this._ensurePaymentsDiscountColumn();
        return new Promise((resolve, reject) => {
            this.db.get(
                `SELECT id, invoice_id, collector_id, amount, payment_method, payment_date, remittance_status
                 FROM payments
                 WHERE invoice_id = ? AND collector_id = ?
                   AND IFNULL(payment_type, 'collector') = 'collector'
                 ORDER BY id DESC LIMIT 1`,
                [invoiceId, collectorId],
                (err, row) => (err ? reject(err) : resolve(row || null))
            );
        });
    }

    /**
     * Nominal resi/nota: tagihan invoice, diskon, dan jumlah yang benar-benar dibayar pelanggan.
     */
    async getCollectorReceiptTotalsForInvoice(invoiceId) {
        await this._ensurePaymentsDiscountColumn();
        const id = parseInt(String(invoiceId), 10);
        if (!Number.isFinite(id) || id <= 0) return null;
        return new Promise((resolve, reject) => {
            this.db.get(
                `SELECT p.amount, p.discount_amount, p.notes, p.payment_method, p.payment_date,
                        i.amount AS invoice_amount
                 FROM payments p
                 INNER JOIN invoices i ON i.id = p.invoice_id
                 WHERE p.invoice_id = ?
                   AND IFNULL(p.payment_type, 'collector') = 'collector'
                 ORDER BY datetime(COALESCE(p.payment_date, '1970-01-01')) DESC, p.id DESC
                 LIMIT 1`,
                [id],
                (err, row) => {
                    if (err) return reject(err);
                    if (!row) return resolve(null);
                    const disc = effectivePaymentDiscount(row);
                    const tag = Number(row.invoice_amount) || Number(row.amount) || 0;
                    const paid = Math.max(0, Math.round((tag - disc) * 100) / 100);
                    resolve({
                        discount_amount: disc,
                        amount_paid: paid,
                        invoice_amount: tag,
                        payment_method: row.payment_method,
                        payment_date: row.payment_date
                    });
                }
            );
        });
    }

    /**
     * Aggregate totals for several invoices paid in one collector submit (diskon biasanya di baris pertama).
     */
    async getCollectorReceiptTotalsForInvoices(invoiceIds) {
        const ids = [...new Set((invoiceIds || [])
            .map((v) => parseInt(String(v), 10))
            .filter((id) => Number.isFinite(id) && id > 0))];
        if (!ids.length) return null;
        if (ids.length === 1) return this.getCollectorReceiptTotalsForInvoice(ids[0]);

        let gross = 0;
        let discount = 0;
        let paid = 0;
        let payment_method = '';
        let payment_date = '';
        for (const id of ids) {
            const row = await this.getCollectorReceiptTotalsForInvoice(id);
            if (!row) continue;
            gross += Number(row.invoice_amount) || 0;
            discount += Number(row.discount_amount) || 0;
            paid += Number(row.amount_paid) || 0;
            if (!payment_method && row.payment_method) payment_method = row.payment_method;
            if (!payment_date && row.payment_date) payment_date = row.payment_date;
            else if (row.payment_date && payment_date) {
                const a = new Date(row.payment_date).getTime();
                const b = new Date(payment_date).getTime();
                if (Number.isFinite(a) && (!Number.isFinite(b) || a > b)) payment_date = row.payment_date;
            }
        }
        return {
            discount_amount: Math.round(discount),
            amount_paid: Math.round(paid * 100) / 100,
            invoice_amount: Math.round(gross * 100) / 100,
            payment_method,
            payment_date
        };
    }

    /**
     * Invoice lunas yang dibayar bersama invoice acuan (±2 menit, sesi pelunasan kolektor yang sama).
     */
    async findSiblingCollectorPaidInvoiceIds(customerId, anchorInvoiceId) {
        const cid = parseInt(String(customerId), 10);
        const anchorId = parseInt(String(anchorInvoiceId), 10);
        if (!Number.isFinite(cid) || cid <= 0 || !Number.isFinite(anchorId) || anchorId <= 0) {
            return Number.isFinite(anchorId) && anchorId > 0 ? [anchorId] : [];
        }
        await this._ensurePaymentsDiscountColumn();
        return new Promise((resolve, reject) => {
            this.db.all(
                `SELECT DISTINCT p.invoice_id AS invoice_id
                 FROM payments p
                 INNER JOIN invoices i ON i.id = p.invoice_id
                 WHERE i.customer_id = ?
                   AND LOWER(IFNULL(i.status, '')) = 'paid'
                   AND IFNULL(p.payment_type, 'collector') = 'collector'
                   AND p.payment_date IS NOT NULL
                   AND ABS(
                     strftime('%s', p.payment_date)
                     - COALESCE(
                       (SELECT strftime('%s', p2.payment_date)
                        FROM payments p2
                        WHERE p2.invoice_id = ?
                          AND IFNULL(p2.payment_type, 'collector') = 'collector'
                          AND p2.payment_date IS NOT NULL
                        ORDER BY datetime(p2.payment_date) DESC, p2.id DESC
                        LIMIT 1),
                       0
                     )
                   ) <= 120
                 ORDER BY p.invoice_id ASC`,
                [cid, anchorId],
                (err, rows) => {
                    if (err) return reject(err);
                    const ids = (rows || [])
                        .map((r) => parseInt(String(r.invoice_id), 10))
                        .filter((id) => Number.isFinite(id) && id > 0);
                    if (!ids.includes(anchorId)) ids.push(anchorId);
                    resolve([...new Set(ids)].sort((a, b) => a - b));
                }
            );
        });
    }

    /** Simpan bukti transfer pada baris payments (bukan collector_payments). */
    async updatePaymentProof(paymentId, relativePath) {
        if (!paymentId || !relativePath) return;
        await this._ensurePaymentsProofColumn();
        return new Promise((resolve, reject) => {
            this.db.run(
                'UPDATE payments SET payment_proof = ? WHERE id = ?',
                [relativePath, paymentId],
                (err) => (err ? reject(err) : resolve())
            );
        });
    }

    /**
     * Pembayaran kolektor via transfer — langsung masuk rekapan setoran kantor (bukan setoran tunai kolektor).
     * Mencatat riwayat penerimaan kasir dan menandai baris payment sudah diakui kantor.
     */
    async markCollectorPaymentAsOfficeTransferReceived(paymentId) {
        await this._ensureRemittanceNetAppliedColumn();
        await this._ensurePaymentsProofColumn();
        const row = await new Promise((resolve, reject) => {
            this.db.get(
                `SELECT p.id, p.collector_id, p.invoice_id, p.amount, p.commission_amount,
                        p.discount_amount, p.notes, p.payment_method, p.payment_proof,
                        p.remittance_status,
                        COALESCE(i.amount, 0) as invoice_amount, i.invoice_number
                 FROM payments p
                 INNER JOIN invoices i ON i.id = p.invoice_id
                 WHERE p.id = ? AND IFNULL(p.payment_type, 'collector') = 'collector'`,
                [paymentId],
                (err, r) => (err ? reject(err) : resolve(r))
            );
        });
        if (!row || !isCollectorTransferPaymentMethod(row.payment_method)) return;
        if (row.remittance_status === 'remitted') return;

        const jumlah = paymentJumlahSetelahDiskon(row);
        const invLabel = row.invoice_number ? String(row.invoice_number) : `INV-${row.invoice_id}`;
        const receiptNotes = `Transfer langsung ke rekening kantor — ${invLabel}`;

        await new Promise((resolve, reject) => {
            this.db.run(
                `UPDATE payments SET
                    remittance_status = 'remitted',
                    remittance_date = datetime('now','localtime'),
                    remittance_notes = ?,
                    remittance_net_applied = 0
                 WHERE id = ?`,
                [receiptNotes, paymentId],
                (err) => (err ? reject(err) : resolve())
            );
        });

        await this.insertCollectorRemittanceReceipt({
            collector_id: row.collector_id,
            amount_net: jumlah,
            payment_method: 'transfer',
            notes: receiptNotes,
            received_at: new Date().toISOString(),
            payment_id: paymentId
        });
    }

    async getCollectorById(collectorId) {
        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            this.db.get('SELECT * FROM collectors WHERE id = ?' + _t.sql, [collectorId, ..._t.params], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
    }

    async recordCollectorPaymentRecord(paymentData) {
        await this._ensureCollectorPaymentsTableSchema();
        const tenantIdForRow = this._resolveTenantIdForInsert(paymentData && paymentData.tenant_id);
        return new Promise((resolve, reject) => {
            const { collector_id, customer_id, amount, payment_amount, commission_amount, payment_method, notes, status } = paymentData;
            
            const sql = `INSERT INTO collector_payments (
                collector_id, customer_id, amount, payment_amount, commission_amount,
                payment_method, notes, status, collected_at, tenant_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'), ?)`;
            
            this.db.run(sql, [
                collector_id, customer_id, amount, payment_amount, commission_amount,
                payment_method, notes, status, tenantIdForRow
            ], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ 
                        success: true, 
                        id: this.lastID,
                        tenant_id: tenantIdForRow,
                        ...paymentData 
                    });
                }
            });
        });
    }

    async getCollectorAssignedCustomerCount(collectorId) {
        const hasAreas = await this._hasAreasReferenceTable();
        const areaRowMatch = this._sqlCustomerMatchesCollectorAreaRow(hasAreas, 'cra');
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT COUNT(DISTINCT c.id) as count 
                FROM customers c 
                LEFT JOIN collector_areas cra ON (
                    cra.collector_id = ?
                    AND ${areaRowMatch}
                )
                LEFT JOIN collector_assignments ca ON (c.id = ca.customer_id AND ca.collector_id = ?)
                WHERE cra.collector_id IS NOT NULL OR ca.collector_id IS NOT NULL
            `;
            this.db.get(sql, [collectorId, collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(row ? row.count : 0);
            });
        });
    }

    async getCollectorAreas(collectorId) {
        await this._ensureCollectorAreasAreaColumn();
        return new Promise((resolve, reject) => {
            this.db.all('SELECT COALESCE(area, area_name) AS area FROM collector_areas WHERE collector_id = ?', [collectorId], (err, rows) => {
                if (err) reject(err);
                else resolve((rows || []).map(r => r.area));
            });
        });
    }

    /**
     * Unique area per tenant (bukan global) — skema lama pakai index global
     * idx_collector_areas_area_lower_unique yang bentrok antar tenant.
     */
    async _ensureCollectorAreaUniqueAreaIndex() {
        if (this._collectorAreaUniqueEnsured) return;
        await this._ensureCollectorAreasAreaColumn();
        const areaExpr = this._collectorAreasHasAreaName
            ? 'LOWER(TRIM(COALESCE(area, area_name)))'
            : 'LOWER(TRIM(area))';
        await new Promise((resolve) => {
            this.db.serialize(() => {
                this.db.run(
                    'DROP INDEX IF EXISTS idx_collector_areas_area_lower_unique',
                    () => {
                        this.db.run(
                            `CREATE UNIQUE INDEX IF NOT EXISTS idx_collector_areas_tenant_area_lower_unique
                             ON collector_areas(tenant_id, ${areaExpr})`,
                            (err) => {
                                if (err) {
                                    console.warn(
                                        '[billing] idx_collector_areas_tenant_area_lower_unique:',
                                        err.message
                                    );
                                }
                                this._collectorAreaUniqueEnsured = true;
                                resolve();
                            }
                        );
                    }
                );
            });
        });
    }

    /**
     * Peta area → kolektor yang memegangnya (nama area persis seperti di collector_areas).
     * Di-scope ke tenant aktif agar mapping tenant lain tidak menandai area "sudah dipakai".
     */
    async getCollectorAreaAssignmentMap() {
        await this._ensureCollectorAreasAreaColumn();
        const tenantId = hasTenantContext() ? getTenantId() : null;
        return new Promise((resolve, reject) => {
            const params = [];
            let tenantSql = '';
            if (tenantId != null) {
                tenantSql = ' AND ca.tenant_id = ?';
                params.push(tenantId);
            }
            this.db.all(
                `SELECT COALESCE(ca.area, ca.area_name) AS area, ca.collector_id, c.name AS collector_name
                 FROM collector_areas ca
                 INNER JOIN collectors c ON c.id = ca.collector_id
                 WHERE TRIM(IFNULL(COALESCE(ca.area, ca.area_name), '')) != ''${tenantSql}`,
                params,
                (err, rows) => {
                    if (err) return reject(err);
                    const map = {};
                    (rows || []).forEach((r) => {
                        const key = String(r.area || '').trim();
                        if (!key) return;
                        map[key] = {
                            collectorId: Number(r.collector_id),
                            collectorName: r.collector_name || ''
                        };
                    });
                    resolve(map);
                }
            );
        });
    }

    async saveCollectorAreas(collectorId, areas) {
        // Tangkap tenant_id SINKRON sebelum await (ALS sqlite sering hilang setelah Promise).
        const tenantIdForRow = this._resolveTenantIdForInsert();
        await this._ensureCollectorAreaUniqueAreaIndex();
        const cid = parseInt(String(collectorId), 10);
        if (!Number.isFinite(cid) || cid <= 0) {
            throw new Error('ID kolektor tidak valid');
        }
        const normalized = [
            ...new Set(
                (areas || [])
                    .map((a) => String(a || '').trim())
                    .filter((a) => a.length > 0)
            )
        ];
        const conflicts = await new Promise((resolve, reject) => {
            if (normalized.length === 0) return resolve([]);
            const placeholders = normalized
                .map(() => 'LOWER(TRIM(?)) = LOWER(TRIM(COALESCE(ca.area, ca.area_name)))')
                .join(' OR ');
            this.db.all(
                `SELECT COALESCE(ca.area, ca.area_name) AS area, ca.collector_id, c.name AS collector_name
                 FROM collector_areas ca
                 INNER JOIN collectors c ON c.id = ca.collector_id
                 WHERE ca.collector_id != ?
                   AND ca.tenant_id = ?
                   AND (${placeholders})`,
                [cid, tenantIdForRow, ...normalized],
                (err, rows) => (err ? reject(err) : resolve(rows || []))
            );
        });
        if (conflicts.length > 0) {
            const detail = conflicts
                .map((r) => `"${r.area}" → ${r.collector_name || 'kolektor lain'}`)
                .join(', ');
            throw new Error(`Area sudah di-assign ke kolektor lain: ${detail}`);
        }
        return new Promise((resolve, reject) => {
            this.db.serialize(() => {
                this.db.run('DELETE FROM collector_areas WHERE collector_id = ?', [cid], (err) => {
                    if (err) return reject(err);

                    if (normalized.length === 0) return resolve();

                    // Skema lama: area_name NOT NULL; skema baru: hanya area.
                    // Isi keduanya jika kolom area_name masih ada.
                    const hasAreaName = !!this._collectorAreasHasAreaName;
                    const stmt = this.db.prepare(
                        hasAreaName
                            ? 'INSERT INTO collector_areas (collector_id, area, area_name, tenant_id) VALUES (?, ?, ?, ?)'
                            : 'INSERT INTO collector_areas (collector_id, area, tenant_id) VALUES (?, ?, ?)'
                    );
                    let rejected = false;
                    const fail = (e) => {
                        if (rejected) return;
                        rejected = true;
                        try {
                            stmt.finalize(() => {});
                        } catch (_) {
                            /* ignore */
                        }
                        const msg = String((e && e.message) || e || '');
                        if (msg.includes('UNIQUE') || msg.includes('unique')) {
                            reject(
                                new Error(
                                    'Area tidak boleh dobel. Satu area hanya untuk satu kolektor.'
                                )
                            );
                        } else {
                            reject(e);
                        }
                    };
                    for (const area of normalized) {
                        if (hasAreaName) {
                            stmt.run(cid, area, area, tenantIdForRow, (runErr) => {
                                if (runErr) fail(runErr);
                            });
                        } else {
                            stmt.run(cid, area, tenantIdForRow, (runErr) => {
                                if (runErr) fail(runErr);
                            });
                        }
                    }
                    stmt.finalize((errFinalize) => {
                        if (rejected) return;
                        if (errFinalize) fail(errFinalize);
                        else resolve();
                    });
                });
            });
        });
    }

    async getCollectorTodayPayments(collectorId, startOfDay, endOfDay) {
        return new Promise((resolve, reject) => {
            this.db.get(`
                SELECT COALESCE(SUM(payment_amount), 0) as total
                FROM collector_payments 
                WHERE collector_id = ? AND date(collected_at) = date(?) AND status = 'completed'
            `, [collectorId, startOfDay.toISOString()], (err, row) => {
                if (err) reject(err);
                else resolve(Math.round(parseFloat(row ? row.total : 0)));
            });
        });
    }

    // Get current month's total commission (reset every month)
    async getCollectorTotalCommission(collectorId) {
        return new Promise((resolve, reject) => {
            const sql = "SELECT COALESCE(SUM(commission_amount), 0) as total FROM payments WHERE collector_id = ? AND status = 'completed'";
            this.db.get(sql, [collectorId], (err, row) => {
                if (err) reject(err);
                else resolve(row ? row.total : 0);
            });
        });
    }

    async getCollectorDashboardStats(collectorId, month = null, year = null) {
        const dateObj = new Date();
        const isYearRange = String(month) === 'all' || String(month) === '0';
        const filterMonth = isYearRange ? null : (month || (dateObj.getMonth() + 1)).toString().padStart(2, '0');
        const filterYear = (year || dateObj.getFullYear()).toString();
        
        const todayStr = new Date(dateObj.getTime() - (dateObj.getTimezoneOffset() * 60000)).toISOString().split('T')[0];

        try {
            await this._ensureCollectorPaymentColumns();
            await this._ensureRemittanceNetAppliedColumn();
            const hasAreas = await this._hasAreasReferenceTable();
            const areaRowMatch = this._sqlCustomerMatchesCollectorAreaRow(hasAreas, 'cra');
            /** Sama pool pelanggan dengan getCollectorCustomers: area kolektor ATAU penugasan manual. */
            const invoicePeriodWhere = isYearRange
                ? `strftime('%Y', i.created_at) = ?`
                : `strftime('%m', i.created_at) = ? AND strftime('%Y', i.created_at) = ?`;
            const paymentPeriodWhere = isYearRange
                ? `strftime('%Y', p.payment_date) = ?`
                : `strftime('%m', p.payment_date) = ? AND strftime('%Y', p.payment_date) = ?`;
            // Rentang longgar (±1 hari untuk offset zona waktu) agar index created_at terpakai;
            // filter strftime di atas tetap menentukan hasil akhirnya.
            const periodStart = isYearRange ? `${filterYear}-01-01` : `${filterYear}-${filterMonth}-01`;
            const periodEnd = isYearRange
                ? `${Number(filterYear) + 1}-01-01`
                : (filterMonth === '12'
                    ? `${Number(filterYear) + 1}-01-01`
                    : `${filterYear}-${String(Number(filterMonth) + 1).padStart(2, '0')}-01`);
            /**
             * Satu pass untuk tagihan (semua), tagihan lunas, dan belum lunas.
             * EXISTS (bukan LEFT JOIN) agar 1 invoice tidak terjumlah 2x bila cocok >1 baris collector_areas.
             */
            const qTagihanPool = `
                SELECT
                    COUNT(*) AS tagihan_count,
                    COALESCE(SUM(i.amount), 0) AS tagihan_total,
                    COALESCE(SUM(CASE WHEN i.status = 'paid' THEN 1 ELSE 0 END), 0) AS lunas_count,
                    COALESCE(SUM(CASE WHEN i.status = 'paid' THEN i.amount ELSE 0 END), 0) AS lunas_total,
                    COUNT(DISTINCT CASE WHEN i.status = 'unpaid' THEN i.customer_id END) AS belum_count,
                    COALESCE(SUM(CASE WHEN i.status = 'unpaid' THEN i.amount ELSE 0 END), 0) AS belum_total
                FROM invoices i
                INNER JOIN customers c ON i.customer_id = c.id
                WHERE i.created_at >= date(?, '-1 day')
                  AND i.created_at < date(?, '+1 day')
                  AND ${invoicePeriodWhere}
                  AND CAST(i.amount AS REAL) > 0
                  AND (
                      EXISTS (SELECT 1 FROM collector_areas cra WHERE cra.collector_id = ? AND ${areaRowMatch})
                      OR EXISTS (
                          SELECT 1 FROM collector_assignments casm
                          WHERE casm.customer_id = c.id AND casm.collector_id = ?
                      )
                  )
            `;
            
            const qLunas = `
                SELECT COUNT(DISTINCT i.customer_id) as count, COALESCE(SUM(p.amount), 0) as total
                FROM payments p
                INNER JOIN invoices i ON p.invoice_id = i.id
                WHERE p.collector_id = ?
                AND ${paymentPeriodWhere}
            `;
            
            const qLunasHariIni = `
                SELECT COUNT(DISTINCT i.customer_id) as count, COALESCE(SUM(p.amount), 0) as total
                FROM payments p
                INNER JOIN invoices i ON p.invoice_id = i.id
                WHERE p.collector_id = ?
                AND strftime('%Y-%m-%d', p.payment_date) = ?
            `;
            
            const qSetoran = `
                SELECT 
                    COALESCE((
                        SELECT SUM(r.amount_net)
                        FROM collector_remittance_receipts r
                        WHERE r.collector_id = ?
                          AND r.payment_id IS NULL
                          AND LOWER(COALESCE(r.notes, '')) NOT LIKE '%transfer langsung ke rekening kantor%'
                          AND ${
                              isYearRange
                                  ? `strftime('%Y', COALESCE(r.received_at, r.created_at)) = ?`
                                  : `strftime('%m', COALESCE(r.received_at, r.created_at)) = ? AND strftime('%Y', COALESCE(r.received_at, r.created_at)) = ?`
                          }
                    ), 0) as sudah_setor,
                    COALESCE(SUM(
                        CASE WHEN NOT ${sqlPaymentMethodIsTransfer('p')}
                        THEN (COALESCE(i.amount, 0) - COALESCE(p.discount_amount, 0) - COALESCE(p.commission_amount, 0))
                        ELSE 0 END
                    ), 0) as lunas_kolektor_tunai
                FROM payments p
                INNER JOIN invoices i ON i.id = p.invoice_id
                WHERE p.collector_id = ? AND p.payment_type = 'collector'
                AND ${paymentPeriodWhere}
            `;

            const runGet = (sql, params) => new Promise((resolve, reject) => {
                this.db.get(sql, params, (err, row) => err ? reject(err) : resolve(row || {}));
            });

            const periodParams = isYearRange ? [filterYear] : [filterMonth, filterYear];
            const poolParams = [periodStart, periodEnd, ...periodParams, collectorId, collectorId];
            const setoranReceiptParams = isYearRange
                ? [collectorId, filterYear, collectorId, ...periodParams]
                : [collectorId, filterMonth, filterYear, collectorId, ...periodParams];
            const [pool, lunas, hariIni, setoranRow] = await Promise.all([
                runGet(qTagihanPool, poolParams),
                runGet(qLunas, [collectorId, ...periodParams]),
                runGet(qLunasHariIni, [collectorId, todayStr]),
                runGet(qSetoran, setoranReceiptParams)
            ]);
            const tagihan = { count: pool.tagihan_count || 0, total: pool.tagihan_total || 0 };
            const tagihanLunas = { count: pool.lunas_count || 0, total: pool.lunas_total || 0 };
            const belumLunas = { count: pool.belum_count || 0, total: pool.belum_total || 0 };

            const sudahSetor = Number(setoranRow.sudah_setor) || 0;
            const lunasTunai = Number(setoranRow.lunas_kolektor_tunai) || 0;
            const setoran = {
                sudah_setor: sudahSetor,
                belum_setor: Math.max(0, Math.round((lunasTunai - sudahSetor) * 100) / 100)
            };

            return { tagihan, tagihanLunas, lunas, belumLunas, hariIni, setoran };
        } catch (error) {
            console.error("Error getCollectorDashboardStats:", error);
            throw error;
        }
    }

    // Get current month's total commission (reset every month)
    async getCollectorTotalCommission(collectorId) {
        return new Promise((resolve, reject) => {
            const now = new Date();
            const year = now.getFullYear();
            const month = now.getMonth() + 1;
            const startDate = new Date(year, month - 1, 1).toISOString();
            const endDate = new Date(year, month, 0, 23, 59, 59).toISOString();
            
            this.db.get(`
                SELECT COALESCE(SUM(commission_amount), 0) as total
                FROM collector_payments 
                WHERE collector_id = ? AND date(collected_at) BETWEEN date(?) AND date(?) AND status = 'completed'
            `, [collectorId, startDate, endDate], (err, row) => {
                if (err) reject(err);
                else resolve(Math.round(parseFloat(row ? row.total : 0)));
            });
        });
    }

    // Get current month's total payments count (reset every month)
    async getCollectorTotalPayments(collectorId) {
        return new Promise((resolve, reject) => {
            const now = new Date();
            const year = now.getFullYear();
            const month = now.getMonth() + 1;
            const startDate = new Date(year, month - 1, 1).toISOString();
            const endDate = new Date(year, month, 0, 23, 59, 59).toISOString();
            
            this.db.get(`
                SELECT COUNT(*) as count
                FROM collector_payments 
                WHERE collector_id = ? AND date(collected_at) BETWEEN date(?) AND date(?) AND status = 'completed'
            `, [collectorId, startDate, endDate], (err, row) => {
                if (err) reject(err);
                else resolve(parseInt(row ? row.count : 0));
            });
        });
    }

    async getCollectorRecentPayments(collectorId, limit = 5) {
        return new Promise((resolve, reject) => {
            this.db.all(`
                SELECT cp.*, c.name as customer_name, c.phone as customer_phone
                FROM collector_payments cp
                LEFT JOIN customers c ON cp.customer_id = c.id
                WHERE cp.collector_id = ? AND cp.status = 'completed'
                ORDER BY cp.collected_at DESC
                LIMIT ?
            `, [collectorId, limit], (err, rows) => {
                if (err) reject(err);
                else {
                    const validRows = (rows || []).map(row => ({
                        ...row,
                        payment_amount: Math.round(parseFloat(row.payment_amount || 0)),
                        commission_amount: Math.round(parseFloat(row.commission_amount || 0)),
                        customer_name: row.customer_name || 'Unknown Customer'
                    }));
                    resolve(validRows);
                }
            });
        });
    }

    async getCollectorAllPayments(collectorId, month = null, year = null) {
        return new Promise((resolve, reject) => {
            // Riwayat dari `payments` (bukan `collector_payments`): baris log kolektor
            // di collector_payments tidak dihapus saat admin membatalkan pembayaran,
            // sedangkan baris payments dihapus — supaya riwayat app kolektor selaras.
            const isYearRange = String(month) === 'all' || String(month) === '0';
            const hasYear = year != null && String(year).trim() !== '';
            const hasMonth = month != null && String(month).trim() !== '' && !isYearRange;
            let periodSql = '';
            if (hasYear && isYearRange) {
                periodSql = ` AND strftime('%Y', COALESCE(p.payment_date, datetime('now','localtime'))) = '${String(year)}'`;
            } else if (hasYear && hasMonth) {
                periodSql = ` AND strftime('%m', COALESCE(p.payment_date, datetime('now','localtime'))) = '${String(month).padStart(2, '0')}'
                  AND strftime('%Y', COALESCE(p.payment_date, datetime('now','localtime'))) = '${String(year)}'`;
            }
            this.db.all(
                `
                SELECT
                    p.id,
                    p.invoice_id,
                    p.collector_id,
                    i.customer_id,
                    p.amount AS payment_amount,
                    COALESCE(p.discount_amount, 0) AS discount_amount,
                    COALESCE(p.commission_amount, 0) AS commission_amount,
                    p.payment_method,
                    p.notes,
                    'completed' AS status,
                    COALESCE(p.payment_date, datetime('now','localtime')) AS collected_at,
                    c.name AS customer_name,
                    c.phone AS customer_phone
                FROM payments p
                INNER JOIN invoices i ON i.id = p.invoice_id
                LEFT JOIN customers c ON c.id = i.customer_id
                WHERE p.collector_id = ?
                  AND IFNULL(p.payment_type, 'collector') = 'collector'
                  ${periodSql}
                ORDER BY collected_at DESC
            `,
                [collectorId],
                (err, rows) => {
                    if (err) reject(err);
                    else {
                        const validRows = (rows || []).map((row) => ({
                            ...row,
                            payment_amount: Math.round(parseFloat(row.payment_amount || 0)),
                            discount_amount: Math.round(parseFloat(row.discount_amount || 0)),
                            commission_amount: Math.round(parseFloat(row.commission_amount || 0)),
                            customer_name: row.customer_name || 'Unknown Customer',
                            collected_at: row.collected_at || new Date().toISOString()
                        }));
                        resolve(validRows);
                    }
                }
            );
        });
    }

    async getUnpaidInvoicesCount() {
        return new Promise((resolve, reject) => {
            this.db.get(`
                SELECT COUNT(*) as count 
                FROM invoices 
                WHERE status = 'unpaid'
            `, [], (err, row) => {
                if (err) reject(err);
                else resolve(parseInt(row ? row.count : 0));
            });
        });
    }

    async getOverdueInvoicesCount() {
        return new Promise((resolve, reject) => {
            this.db.get(`
                SELECT COUNT(*) as count 
                FROM invoices 
                WHERE status = 'unpaid' AND due_date <= date('now','localtime')
            `, [], (err, row) => {
                if (err) reject(err);
                else resolve(parseInt(row ? row.count : 0));
            });
        });
    }

    // Monthly reset methods for collector summary
    async getCollectorMonthlyPayments(collectorId, year, month) {
        return new Promise((resolve, reject) => {
            const startDate = new Date(year, month - 1, 1).toISOString();
            const endDate = new Date(year, month, 0, 23, 59, 59).toISOString();
            
            this.db.get(`
                SELECT COALESCE(SUM(payment_amount), 0) as total
                FROM collector_payments 
                WHERE collector_id = ? AND collected_at >= ? AND collected_at <= ? AND status = 'completed'
            `, [collectorId, startDate, endDate], (err, row) => {
                if (err) reject(err);
                else resolve(Math.round(parseFloat(row ? row.total : 0)));
            });
        });
    }

    async getCollectorMonthlyCommission(collectorId, year, month) {
        return new Promise((resolve, reject) => {
            const startDate = new Date(year, month - 1, 1).toISOString();
            const endDate = new Date(year, month, 0, 23, 59, 59).toISOString();
            
            this.db.get(`
                SELECT COALESCE(SUM(commission_amount), 0) as total
                FROM collector_payments 
                WHERE collector_id = ? AND collected_at >= ? AND collected_at <= ? AND status = 'completed'
            `, [collectorId, startDate, endDate], (err, row) => {
                if (err) reject(err);
                else resolve(Math.round(parseFloat(row ? row.total : 0)));
            });
        });
    }

    async getCollectorMonthlyCount(collectorId, year, month) {
        return new Promise((resolve, reject) => {
            const startDate = new Date(year, month - 1, 1).toISOString();
            const endDate = new Date(year, month, 0, 23, 59, 59).toISOString();
            
            this.db.get(`
                SELECT COUNT(*) as count
                FROM collector_payments 
                WHERE collector_id = ? AND collected_at >= ? AND collected_at <= ? AND status = 'completed'
            `, [collectorId, startDate, endDate], (err, row) => {
                if (err) reject(err);
                else resolve(parseInt(row ? row.count : 0));
            });
        });
    }

    // Save collector monthly summary
    async saveCollectorMonthlySummary(collectorId, year, month, stats) {
        return new Promise((resolve, reject) => {
            const sql = `
                INSERT OR REPLACE INTO collector_monthly_summary (
                    collector_id, year, month, total_payments, total_commission, 
                    payment_count, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))
            `;
            
            this.db.run(sql, [
                collectorId, year, month, 
                stats.total_payments || 0,
                stats.total_commission || 0,
                stats.payment_count || 0
            ], function(err) {
                if (err) reject(err);
                else resolve({ id: this.lastID, collectorId, year, month });
            });
        });
    }

    // Get collector monthly summary
    async getCollectorMonthlySummary(collectorId, year, month) {
        return new Promise((resolve, reject) => {
            this.db.get(`
                SELECT * FROM collector_monthly_summary 
                WHERE collector_id = ? AND year = ? AND month = ?
            `, [collectorId, year, month], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });
    }

    // Get all collector monthly summaries
    async getAllCollectorMonthlySummaries(collectorId, limit = 12) {
        return new Promise((resolve, reject) => {
            this.db.all(`
                SELECT * FROM collector_monthly_summary 
                WHERE collector_id = ?
                ORDER BY year DESC, month DESC
                LIMIT ?
            `, [collectorId, limit], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async getPayments(invoiceId = null) {
        const _t = this._tenantWhere('p');
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT 
                    p.*, 
                    i.invoice_number, 
                    c.username, 
                    c.name as customer_name,
                    c.phone as customer_phone,
                    col.name as collector_name,
                    col.phone as collector_phone
                FROM payments p
                JOIN invoices i ON p.invoice_id = i.id
                JOIN customers c ON i.customer_id = c.id
                LEFT JOIN collectors col ON p.collector_id = col.id
            `;
            
            const params = [];
            const conds = [];
            if (_t.sql) { conds.push('p.tenant_id = ?'); params.push(..._t.params); }
            if (invoiceId) { conds.push('p.invoice_id = ?'); params.push(invoiceId); }
            if (conds.length) sql += ' WHERE ' + conds.join(' AND ');
            
            sql += ` ORDER BY p.payment_date DESC`;
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getCollectorPayments(invoiceId = null) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT 
                    p.*, 
                    i.invoice_number, 
                    c.username, 
                    c.name as customer_name,
                    c.phone as customer_phone,
                    col.name as collector_name,
                    col.phone as collector_phone
                FROM payments p
                JOIN invoices i ON p.invoice_id = i.id
                JOIN customers c ON i.customer_id = c.id
                LEFT JOIN collectors col ON p.collector_id = col.id
                WHERE p.collector_id IS NOT NULL AND col.id IS NOT NULL
            `;
            
            const params = [];
            if (invoiceId) {
                sql += ` AND p.invoice_id = ?`;
                params.push(invoiceId);
            }
            
            sql += ` ORDER BY p.payment_date DESC`;
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getCollectorPaymentsWithFilters(filters = {}) {
        const tenantId = this._resolveTenantIdForRead(filters.tenantId);
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT 
                    p.*, 
                    i.invoice_number, 
                    c.username, 
                    c.name as customer_name,
                    c.phone as customer_phone,
                    col.name as collector_name,
                    col.phone as collector_phone
                FROM payments p
                JOIN invoices i ON p.invoice_id = i.id AND i.tenant_id = p.tenant_id
                JOIN customers c ON i.customer_id = c.id AND c.tenant_id = p.tenant_id
                LEFT JOIN collectors col ON p.collector_id = col.id AND col.tenant_id = p.tenant_id
                WHERE 1=1
            `;
            
            const params = [];
            if (tenantId != null) {
                sql += ` AND p.tenant_id = ? AND c.tenant_id = ?`;
                params.push(tenantId, tenantId);
            } else {
                sql += ` AND 1=0`;
            }
            
            // Date range filter
            if (filters.from) {
                sql += ` AND DATE(p.payment_date) >= ?`;
                params.push(filters.from);
            }
            if (filters.to) {
                sql += ` AND DATE(p.payment_date) <= ?`;
                params.push(filters.to);
            }
            
            // Collector filter
            if (filters.collector_id) {
                sql += ` AND p.collector_id = ?`;
                params.push(filters.collector_id);
            }
            
            // Status filter
            if (filters.status) {
                if (filters.status === 'completed') {
                    sql += ` AND p.payment_date IS NOT NULL`;
                } else if (filters.status === 'received') {
                    sql += ` AND p.remittance_status = 'received'`;
                }
            }
            
            // Search filter
            if (filters.q) {
                sql += ` AND (
                    c.name LIKE ? OR 
                    c.phone LIKE ? OR 
                    i.invoice_number LIKE ? OR 
                    p.notes LIKE ?
                )`;
                const searchTerm = `%${filters.q}%`;
                params.push(searchTerm, searchTerm, searchTerm, searchTerm);
            }

            if (Object.prototype.hasOwnProperty.call(filters, 'area_ids')) {
                const areaScope = this._sqlCustomerInAreaIds('c', filters.area_ids || []);
                sql += ` AND ${areaScope.clause}`;
                params.push(...areaScope.params);
            }
            
            sql += ` ORDER BY datetime(p.payment_date) DESC, p.id DESC`;
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    /**
     * Riwayat pembayaran (admin + kolektor + tipe lain): pelanggan atau member.
     * Tanpa kolom remittance di UI — gunakan untuk halaman all-payments.
     */
    async _ensurePaymentsHistoryIndexes() {
        if (this._paymentsHistoryIndexesEnsured) return;
        const stmts = [
            'CREATE INDEX IF NOT EXISTS idx_payments_tenant_payment_date ON payments(tenant_id, payment_date)',
            'CREATE INDEX IF NOT EXISTS idx_payments_invoice_id ON payments(invoice_id)',
            'CREATE INDEX IF NOT EXISTS idx_payments_tenant_id ON payments(tenant_id)'
        ];
        await Promise.all(
            stmts.map(
                (sql) =>
                    new Promise((resolve) => {
                        this.db.run(sql, () => resolve());
                    })
            )
        );
        this._paymentsHistoryIndexesEnsured = true;
    }

    _allPaymentsHistoryWhere(filters = {}) {
        const lite = !!filters.lite || !!filters.fast;
        let sql = lite
            ? `
            FROM payments p
            JOIN invoices i ON p.invoice_id = i.id AND i.tenant_id = p.tenant_id
            LEFT JOIN customers c ON i.customer_id = c.id AND c.tenant_id = p.tenant_id
            LEFT JOIN collectors col ON p.collector_id = col.id AND col.tenant_id = p.tenant_id
            WHERE 1=1
        `
            : `
            FROM payments p
            JOIN invoices i ON p.invoice_id = i.id AND i.tenant_id = p.tenant_id
            LEFT JOIN customers c ON i.customer_id = c.id AND c.tenant_id = p.tenant_id
            LEFT JOIN members m ON i.member_id = m.id AND m.tenant_id = p.tenant_id
            LEFT JOIN collectors col ON p.collector_id = col.id AND col.tenant_id = p.tenant_id
            WHERE 1=1
        `;
        const params = [];
        const tenantId = this._resolveTenantIdForRead(filters.tenantId);
        if (tenantId != null) {
            sql += ` AND p.tenant_id = ?`;
            params.push(tenantId);
        } else {
            // HTTP/admin tidak boleh lolos tanpa tenant (cegah dump lintas-tenant).
            sql += ` AND 1=0`;
        }
        // Bandingkan kolom mentah (bukan date(column)) agar index payment_date terpakai.
        if (filters.from) {
            const fromRaw = String(filters.from).trim();
            const fromTs = fromRaw.length <= 10 ? `${fromRaw} 00:00:00` : fromRaw;
            sql += ` AND p.payment_date >= ?`;
            params.push(fromTs);
        }
        if (filters.to) {
            const toDay = String(filters.to).trim().slice(0, 10);
            sql += ` AND p.payment_date < date(?, '+1 day')`;
            params.push(toDay);
        }
        if (filters.collector_id) {
            const cid = String(filters.collector_id).trim();
            if (cid === 'admin' || cid === 'office' || cid === 'admin_kantor') {
                sql += ` AND (p.collector_id IS NULL OR col.id IS NULL)`;
            } else {
                sql += ` AND p.collector_id = ?`;
                params.push(cid);
            }
        }
        if (filters.q) {
            const term = `%${String(filters.q).trim()}%`;
            if (lite) {
                sql += ` AND (
                    COALESCE(c.name, '') LIKE ?
                    OR COALESCE(c.phone, '') LIKE ?
                    OR COALESCE(i.invoice_number, '') LIKE ?
                    OR COALESCE(col.name, '') LIKE ?
                )`;
                params.push(term, term, term, term);
            } else {
                sql += ` AND (
                    COALESCE(c.name, '') LIKE ? OR COALESCE(m.name, '') LIKE ?
                    OR COALESCE(c.phone, '') LIKE ? OR COALESCE(m.phone, '') LIKE ?
                    OR COALESCE(i.invoice_number, '') LIKE ?
                    OR COALESCE(p.notes, '') LIKE ?
                    OR COALESCE(col.name, '') LIKE ?
                )`;
                params.push(term, term, term, term, term, term, term);
            }
        }
        const methodGroupSql = sqlPaymentMethodGroup('p', filters.payment_method);
        if (methodGroupSql) sql += methodGroupSql;
        if (Object.prototype.hasOwnProperty.call(filters, 'area_ids')) {
            const areaScope = this._sqlCustomerInAreaIds('c', filters.area_ids || []);
            sql += ` AND i.customer_id IS NOT NULL AND ${areaScope.clause}`;
            params.push(...areaScope.params);
        }
        return { sql, params };
    }

    async getAllPaymentsHistory(filters = {}) {
        await this._ensurePaymentsDiscountColumn();
        await this._ensurePaymentsHistoryIndexes();
        // Skip repair berat saat baca daftar (mobile) — cukup kolom diskon.
        if (!filters.skipRemittanceEnsure) {
            await this._ensureRemittanceNetAppliedColumn();
        }
        const lite = !!filters.lite || !!filters.fast;
        const { sql: whereSql, params: whereParams } = this._allPaymentsHistoryWhere(filters);
        const limit = Math.min(2500, Math.max(1, parseInt(String(filters.limit || 1500), 10) || 1500));
        const params = [...whereParams, limit];
        const nameExpr = lite
            ? `COALESCE(c.name, '—')`
            : `COALESCE(c.name, m.name, '—')`;
        const phoneExpr = lite
            ? `COALESCE(c.phone, '')`
            : `COALESCE(c.phone, m.phone, '')`;
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT
                    p.id,
                    p.payment_date,
                    p.amount,
                    p.commission_amount,
                    p.payment_method,
                    p.payment_type,
                    p.notes,
                    p.collector_id,
                    p.invoice_id,
                    p.remittance_status,
                    COALESCE(p.discount_amount, 0) as discount_amount,
                    COALESCE(i.amount, 0) as invoice_amount,
                    i.invoice_number,
                    i.status as invoice_status,
                    ${nameExpr} as customer_name,
                    ${phoneExpr} as customer_phone,
                    col.name as collector_name
                ${whereSql}
                ORDER BY p.payment_date DESC, p.id DESC
                LIMIT ?
            `;
            this.db.all(sql, params, (err, rows) => {
                if (err) reject(err);
                else {
                    const mapped = (rows || []).map((r) => {
                        const disc = effectivePaymentDiscount(r);
                        const tagihan = paymentInvoiceTagihan(r);
                        const jumlah = paymentJumlahSetelahDiskon({ ...r, discount_amount: disc });
                        return {
                            ...r,
                            discount_amount: disc,
                            invoice_tagihan: tagihan,
                            jumlah_setelah_diskon: jumlah
                        };
                    });
                    resolve(mapped);
                }
            });
        });
    }

    /**
     * Ringkasan cepat untuk mobile: 1 query agregat, tanpa scan semua baris notes.
     * Diskon dari kolom discount_amount (cukup akurat untuk dashboard).
     */
    async getAllPaymentsHistorySummaryFast(filters = {}) {
        await this._ensurePaymentsDiscountColumn();
        await this._ensurePaymentsHistoryIndexes();
        const { sql: whereSql, params: whereParams } = this._allPaymentsHistoryWhere({
            ...filters,
            lite: true,
            fast: true
        });
        const aggSql = `
                SELECT
                    COUNT(*) as transaction_count,
                    COALESCE(SUM(p.amount), 0) as total_amount,
                    COALESCE(SUM(COALESCE(p.commission_amount, 0)), 0) as total_commission,
                    COALESCE(SUM(COALESCE(p.discount_amount, 0)), 0) as total_discount,
                    COALESCE(SUM(COALESCE(i.amount, 0)), 0) as total_tagihan
                ${whereSql}
            `;
        return new Promise((resolve, reject) => {
            this.db.get(aggSql, whereParams, (err, row) => {
                if (err) return reject(err);
                const total_discount = row ? Number(row.total_discount) || 0 : 0;
                const total_tagihan = row ? Number(row.total_tagihan) || 0 : 0;
                const total_commission = row ? Number(row.total_commission) || 0 : 0;
                const total_net = Math.round(total_tagihan - total_discount - total_commission);
                resolve({
                    transaction_count: row ? parseInt(row.transaction_count, 10) || 0 : 0,
                    total_amount: row ? Number(row.total_amount) || 0 : 0,
                    total_tagihan,
                    total_commission,
                    total_net,
                    total_discount
                });
            });
        });
    }

    async getAllPaymentsHistorySummary(filters = {}) {
        if (filters.fast) {
            return this.getAllPaymentsHistorySummaryFast(filters);
        }
        await this._ensurePaymentsDiscountColumn();
        await this._ensureRemittanceNetAppliedColumn();
        const { sql: whereSql, params: whereParams } = this._allPaymentsHistoryWhere(filters);
        const aggSql = `
                SELECT
                    COUNT(*) as transaction_count,
                    COALESCE(SUM(p.amount), 0) as total_amount,
                    COALESCE(SUM(COALESCE(p.commission_amount, 0)), 0) as total_commission
                ${whereSql}
            `;
        const whereRestIdx = whereSql.indexOf('WHERE 1=1');
        const whereRest = whereRestIdx >= 0 ? whereSql.slice(whereRestIdx + 'WHERE 1=1'.length) : '';
        const discSql = `
                SELECT COALESCE(i.amount, 0) as invoice_amount, COALESCE(p.discount_amount, 0) as discount_amount, p.notes
                FROM payments p
                JOIN invoices i ON p.invoice_id = i.id
                LEFT JOIN customers c ON i.customer_id = c.id
                LEFT JOIN members m ON i.member_id = m.id
                LEFT JOIN collectors col ON p.collector_id = col.id
                WHERE 1=1
                ${whereRest}
            `;
        return new Promise((resolve, reject) => {
            this.db.get(aggSql, whereParams, (err, row) => {
                if (err) return reject(err);
                this.db.all(discSql, whereParams, (err2, discRows) => {
                    if (err2) return reject(err2);
                    let total_discount = 0;
                    let total_tagihan = 0;
                    for (const r of discRows || []) {
                        const disc = effectivePaymentDiscount({
                            discount_amount: r.discount_amount,
                            notes: r.notes
                        });
                        total_discount += disc;
                        const tag = paymentInvoiceTagihan(r);
                        total_tagihan += tag;
                    }
                    const total_commission = row ? Number(row.total_commission) || 0 : 0;
                    const total_net = Math.round(total_tagihan - total_discount - total_commission);
                    resolve({
                        transaction_count: row ? parseInt(row.transaction_count, 10) || 0 : 0,
                        total_amount: row ? Number(row.total_amount) || 0 : 0,
                        total_tagihan,
                        total_commission,
                        total_net,
                        total_discount
                    });
                });
            });
        });
    }

    /**
     * Batalkan satu baris pembayaran (admin): hapus baris payments, kembalikan invoice ke unpaid bila sisa pembayaran tidak menutupi tagihan.
     * Menghapus expense komisi kolektor yang cocok (jika ada). Tidak memblokir remitted/parsial — untuk bereskan data kacau di kantor.
     */
    async cancelPaymentById(paymentId) {
        const pid = parseInt(String(paymentId), 10);
        if (!Number.isFinite(pid) || pid <= 0) {
            throw new Error('ID pembayaran tidak valid');
        }

        const dbGet = (sql, params = []) =>
            new Promise((resolve, reject) => {
                this.db.get(sql, params, (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });
        const dbRun = (sql, params = []) =>
            new Promise((resolve, reject) => {
                this.db.run(sql, params, function (err) {
                    if (err) reject(err);
                    else resolve({ changes: this.changes });
                });
            });

        await dbRun('BEGIN IMMEDIATE');
        try {
            const payment = await dbGet('SELECT * FROM payments WHERE id = ?', [pid]);
            if (!payment) {
                throw new Error('Pembayaran tidak ditemukan');
            }

            const invoiceId = payment.invoice_id;
            const commission = Number(payment.commission_amount) || 0;
            const collectorId = payment.collector_id;

            if (commission > 0 && collectorId) {
                await dbRun(
                    `DELETE FROM expenses
                     WHERE description LIKE ?
                       AND notes LIKE '%pembayaran invoice ' || ? || ' via kolektor%'
                       AND ABS(CAST(amount AS REAL) - ?) < 0.05`,
                    [COLLECTOR_COMMISSION_EXPENSE_DESC_PREFIX, String(invoiceId), commission]
                );
            }

            const remittanceRemoved = await this._deleteAutoOfficeTransferRemittanceForPayment(
                payment,
                dbGet,
                dbRun
            );

            const del = await dbRun('DELETE FROM payments WHERE id = ?', [pid]);
            if (!del.changes) {
                throw new Error('Gagal menghapus pembayaran');
            }

            const inv = await dbGet('SELECT id, amount, status FROM invoices WHERE id = ?', [invoiceId]);
            const sumRow = await dbGet(
                'SELECT COALESCE(SUM(amount), 0) as total FROM payments WHERE invoice_id = ?',
                [invoiceId]
            );
            const totalPaid = Number(sumRow?.total) || 0;
            const invAmount = Number(inv?.amount) || 0;
            const tol = 0.009;
            let invoiceRevertedToUnpaid = false;
            if (totalPaid + tol < invAmount) {
                await this.updateInvoiceStatus(invoiceId, 'unpaid', null);
                invoiceRevertedToUnpaid = true;
            }

            await dbRun('COMMIT');
            try {
                logger.info(`[BILLING] Payment ${pid} cancelled; invoice ${invoiceId} unpaid=${invoiceRevertedToUnpaid}`);
            } catch (_) {}
            if (collectorId) {
                setImmediate(() => {
                    try {
                        const cfn = require('./collectorFieldNotifications');
                        cfn.notifyPaymentCancelled(
                            Number(collectorId),
                            pid,
                            `Invoice #${invoiceId} · baris pembayaran dihapus admin`
                        );
                    } catch (_) {}
                });
            }
            return {
                success: true,
                payment_id: pid,
                invoice_id: invoiceId,
                invoice_reverted_unpaid: invoiceRevertedToUnpaid,
                remittance_receipts_removed: remittanceRemoved.deleted || 0
            };
        } catch (e) {
            await dbRun('ROLLBACK').catch(() => {});
            throw e;
        }
    }

    async getAllCollectors() {
        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT id, name, phone, status
                FROM collectors
                WHERE status = 'active'${_t.sql}
                ORDER BY name ASC
            `;
            
            this.db.all(sql, _t.params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getPaymentById(id) {
        const _t = this._tenantWhere('p');
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    p.*, 
                    i.invoice_number, 
                    c.username, 
                    c.name as customer_name,
                    col.name as collector_name,
                    col.phone as collector_phone
                FROM payments p
                JOIN invoices i ON p.invoice_id = i.id
                JOIN customers c ON i.customer_id = c.id
                LEFT JOIN collectors col ON p.collector_id = col.id
                WHERE p.id = ?${_t.sql}
            `;
            
            this.db.get(sql, [id, ..._t.params], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    async updatePayment(id, paymentData) {
        return new Promise((resolve, reject) => {
            const { amount, payment_method, reference_number, notes } = paymentData;
            const sql = `UPDATE payments SET amount = ?, payment_method = ?, reference_number = ?, notes = ? WHERE id = ?`;
            this.db.run(sql, [amount, payment_method, reference_number, notes, id], (err) => {
                if (err) {
                    reject(err);
                } else {
                    this.getPaymentById(id).then(resolve).catch(reject);
                }
            });
        });
    }

    async deletePayment(id) {
        return new Promise((resolve, reject) => {
            // Ambil payment terlebih dahulu untuk reference
            this.getPaymentById(id).then(payment => {
                if (!payment) return reject(new Error('Payment not found'));
                const sql = `DELETE FROM payments WHERE id = ?`;
                this.db.run(sql, [id], (err) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve(payment);
                    }
                });
            }).catch(reject);
        });
    }

    // Utility functions
    generateInvoiceNumber() {
        // Format lama INV-YYYYMM-#### (hanya 10.000 slot/bulan) habis → UNIQUE constraint massal.
        // Pakai 10 hex (40 bit) agar aman untuk puluhan ribu tagihan + generate paralel.
        const crypto = require('crypto');
        const date = new Date();
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const suffix = crypto.randomBytes(5).toString('hex');
        return `INV-${year}${month}-${suffix}`;
    }

    // Calculate next due date based on renewal type
    calculateNextDueDate(customer, currentDueDate, paymentDate) {
        const renewalType = customer.renewal_type || 'renewal';
        const fixDate = customer.fix_date || customer.billing_day || 15;
        const payment = new Date(paymentDate);
        const currentDue = new Date(currentDueDate);
        
        if (renewalType === 'fix_date') {
            // Fix Date: Tanggal jatuh tempo tetap sesuai fix_date
            const nextDue = new Date(currentDue);
            nextDue.setMonth(nextDue.getMonth() + 1);
            nextDue.setDate(Math.min(fixDate, new Date(nextDue.getFullYear(), nextDue.getMonth() + 1, 0).getDate()));
            return nextDue.toISOString().split('T')[0];
        } else {
            // Renewal: Tanggal jatuh tempo mengikuti tanggal pembayaran
            // Jika bayar sebelum jatuh tempo, tanggal tetap
            // Jika bayar setelah jatuh tempo, tanggal berubah sesuai tanggal bayar
            
            if (payment <= currentDue) {
                // Bayar sebelum atau tepat jatuh tempo: tanggal tetap
                const nextDue = new Date(currentDue);
                nextDue.setMonth(nextDue.getMonth() + 1);
                return nextDue.toISOString().split('T')[0];
            } else {
                // Bayar setelah jatuh tempo: tanggal berubah sesuai tanggal bayar
                const nextDue = new Date(payment);
                nextDue.setMonth(nextDue.getMonth() + 1);
                return nextDue.toISOString().split('T')[0];
            }
        }
    }

    // Sync billing date for renewal customers after payment
    async syncBillingDateForRenewal(customerId, nextDueDate) {
        return new Promise((resolve, reject) => {
            // Get customer data
            this.db.get('SELECT * FROM customers WHERE id = ?', [customerId], (err, customer) => {
                if (err) {
                    reject(err);
                    return;
                }
                
                if (!customer) {
                    reject(new Error('Customer not found'));
                    return;
                }
                
                // Only sync for renewal customers
                if (customer.renewal_type !== 'renewal') {
                    resolve({ success: true, message: 'Not a renewal customer, no sync needed' });
                    return;
                }
                
                // Extract day from next due date
                const nextDue = new Date(nextDueDate);
                const newBillingDay = nextDue.getDate();
                
                // Update billing_day in customers table
                this.db.run(
                    'UPDATE customers SET billing_day = ? WHERE id = ?',
                    [newBillingDay, customerId],
                    function(err) {
                        if (err) {
                            reject(err);
                        } else {
                            resolve({
                                success: true,
                                message: `Billing day updated to ${newBillingDay} for customer ${customer.name}`,
                                oldBillingDay: customer.billing_day,
                                newBillingDay: newBillingDay
                            });
                        }
                    }
                );
            });
        });
    }

    // Process direct payment with idempotency check
    async processDirectPaymentWithIdempotency(invoice, result, gateway) {
        try {
            logger.info(`[WEBHOOK] Processing direct payment for invoice: ${invoice.id}`);

            // Check if payment already exists to prevent duplicates
            const existingPaymentSql = `
                SELECT id FROM payments 
                WHERE invoice_id = ? AND reference_number = ? AND payment_method = 'online'
            `;
            
            const existingPayment = await new Promise((resolve, reject) => {
                this.db.get(existingPaymentSql, [invoice.id, result.order_id], (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });

            if (existingPayment) {
                logger.warn(`[WEBHOOK] Payment already exists for invoice ${invoice.id}, order ${result.order_id}. Skipping duplicate.`);
                return { success: true, message: 'Payment already processed', duplicate: true };
            }

            // Mark invoice paid and record payment
            await this.updateInvoiceStatus(invoice.id, 'paid', 'online');
            const paymentData = {
                invoice_id: invoice.id,
                amount: result.amount || invoice.amount,
                payment_method: 'online',
                reference_number: result.order_id,
                notes: `Payment via ${gateway} - ${result.payment_type || 'online'}`
            };
            await this.recordPayment(paymentData);

            logger.info(`[WEBHOOK] Direct payment processed successfully for invoice: ${invoice.id}`);
            
            // Restore service if eligible (for both member and customer)
            const isMemberInvoice = invoice.member_id !== null && invoice.member_id !== undefined;
            
            try {
                if (isMemberInvoice) {
                    // Handle member payment
                    const member = await this.getMemberById(invoice.member_id);
                    if (member && (member.status === 'isolir' || member.status === 'suspend')) {
                        const memberInvoices = await this.getInvoices(member.hotspot_username || member.username);
                        const unpaid = memberInvoices.filter(i => i.status === 'unpaid');
                        if (unpaid.length === 0) {
                            const serviceSuspension = require('./serviceSuspension');
                            logger.info(`[WEBHOOK] Restoring member service (direct payment) for ${member.name} (${member.hotspot_username})`);
                            await serviceSuspension.restoreMemberService(member, `Payment via ${gateway} (direct payment)`);
                        }
                    }
                } else {
                    // Handle customer payment
                    const customer = await this.getCustomerById(invoice.customer_id);
                    const { shouldAutoRestoreCustomer: shouldRestoreDirect } = require('../utils/customerSuspendReason');
                    if (shouldRestoreDirect(customer)) {
                        const invoices = await this.getInvoicesByCustomer(customer.id);
                        const unpaid = invoices.filter(i => i.status === 'unpaid');
                        if (unpaid.length === 0) {
                            const serviceSuspension = require('./serviceSuspension');
                            await serviceSuspension.restoreCustomerService(customer);
                        }
                    }
                }
            } catch (restoreErr) {
                logger.error(`[WEBHOOK] Error restoring service after direct payment:`, restoreErr);
            }
            
            return { success: true, message: 'Payment processed successfully' };
        } catch (error) {
            logger.error(`[WEBHOOK] Error processing direct payment:`, error);
            throw error;
        }
    }

    // Generate username otomatis berdasarkan nomor telepon
    generateUsername(phone) {
        // Ambil 4 digit terakhir dari nomor telepon
        const last4Digits = phone.slice(-4);
        const timestamp = Date.now().toString().slice(-6);
        // Tambah random string untuk menghindari collision
        const randomStr = Math.random().toString(36).substring(2, 6);
        return `cust_${last4Digits}_${timestamp}_${randomStr}`;
    }

    // Generate PPPoE username otomatis
    generatePPPoEUsername(phone) {
        // Ambil 4 digit terakhir dari nomor telepon
        const last4Digits = phone.slice(-4);
        // Tambah random string untuk menghindari collision
        const randomStr = Math.random().toString(36).substring(2, 4);
        return `pppoe_${last4Digits}_${randomStr}`;
    }

    // Generate Customer ID 6 digit numerik yang unik
    async generateCustomerId() {
        return new Promise((resolve, reject) => {
            const maxAttempts = 100;
            let attempts = 0;
            
            // First, ensure customer_id column exists
            this.db.run("ALTER TABLE customers ADD COLUMN customer_id TEXT", (alterErr) => {
                // Ignore error if column already exists
                if (alterErr && !alterErr.message.includes('duplicate column name')) {
                    console.warn('Warning: Could not add customer_id column:', alterErr.message);
                }
                
                // Create index if not exists
                this.db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_customer_id ON customers(customer_id)", (indexErr) => {
                    if (indexErr) {
                        console.warn('Warning: Could not create index for customer_id:', indexErr.message);
                    }
                    
                    const tryGenerate = () => {
                        attempts++;
                        if (attempts > maxAttempts) {
                            return reject(new Error('Failed to generate unique customer ID after maximum attempts'));
                        }
                        
                        // Generate 6 digit number (100000 - 999999)
                        const customerId = Math.floor(100000 + Math.random() * 900000).toString();
                        
                        // Check if ID already exists
                        this.db.get('SELECT id FROM customers WHERE customer_id = ?', [customerId], (err, row) => {
                            if (err) {
                                // If column doesn't exist, try to add it and retry
                                if (err.message.includes('no such column: customer_id')) {
                                    // Column doesn't exist, add it and retry
                                    this.db.run("ALTER TABLE customers ADD COLUMN customer_id TEXT", (addErr) => {
                                        if (addErr && !addErr.message.includes('duplicate column name')) {
                                            return reject(new Error('Customer ID column does not exist and could not be created: ' + addErr.message));
                                        }
                                        // Retry after adding column
                                        setTimeout(() => tryGenerate(), 100);
                                    });
                                } else {
                                    return reject(err);
                                }
                            } else {
                                if (row) {
                                    // ID already exists, try again
                                    return tryGenerate();
                                } else {
                                    // ID is unique, return it
                                    resolve(customerId);
                                }
                            }
                        });
                    };
                    
                    tryGenerate();
                });
            });
        });
    }

    // Generate customer_id untuk customer yang sudah ada (tanpa customer_id)
    async generateCustomerIdsForExistingCustomers() {
        return new Promise((resolve, reject) => {
            this.db.all('SELECT id FROM customers WHERE customer_id IS NULL OR customer_id = ""', [], async (err, rows) => {
                if (err) {
                    console.error('Error getting customers without customer_id:', err);
                    return reject(err);
                }
                
                if (!rows || rows.length === 0) {
                    return resolve();
                }
                
                console.log(`Generating customer_id for ${rows.length} existing customers...`);
                
                for (const row of rows) {
                    try {
                        const customerId = await this.generateCustomerId();
                        this.db.run('UPDATE customers SET customer_id = ? WHERE id = ?', [customerId, row.id], (updateErr) => {
                            if (updateErr) {
                                console.error(`Error updating customer_id for customer ${row.id}:`, updateErr);
                            } else {
                                console.log(`Generated customer_id ${customerId} for customer ${row.id}`);
                            }
                        });
                    } catch (genErr) {
                        console.error(`Error generating customer_id for customer ${row.id}:`, genErr);
                    }
                }
                
                resolve();
            });
        });
    }

    async getOverdueInvoicesCount() {
        return new Promise((resolve) => {
            const sql = "SELECT COUNT(*) as count FROM invoices WHERE status = 'unpaid' AND DATE(due_date) < DATE('now')";
            this.db.get(sql, [], (err, row) => resolve(row ? row.count : 0));
        });
    }

    async getUnpaidInvoicesCount() {
        return new Promise((resolve) => {
            const sql = "SELECT COUNT(*) as count FROM invoices WHERE status = 'unpaid'";
            this.db.get(sql, [], (err, row) => resolve(row ? row.count : 0));
        });
    }

    async getBillingStats(options = {}) {
        // PENTING: tangkap konteks tenant SEKARANG (sinkron), sebelum masuk callback
        // sqlite. AsyncLocalStorage hilang di dalam callback native sqlite, jadi bila
        // hasTenantContext() dipanggil di dalam callback hasilnya selalu false.
        const _tId = (options.tenantId != null)
            ? options.tenantId
            : (hasTenantContext() ? getTenantId() : null);
        const _tScope = _tId != null;
        return new Promise((resolve, reject) => {
            // Get current month date range
            const currentDate = new Date();
            const currentMonth = currentDate.getMonth();
            const currentYear = currentDate.getFullYear();
            const currentMonthStart = new Date(currentYear, currentMonth, 1);
            const currentMonthEnd = new Date(currentYear, currentMonth + 1, 0);
            const currentMonthStartStr = currentMonthStart.toISOString().split('T')[0];
            const currentMonthEndStr = currentMonthEnd.toISOString().split('T')[0];
            
            // Check if invoice_type column exists first
            this.db.get("PRAGMA table_info(invoices)", (err, pragmaResult) => {
                if (err) {
                    reject(err);
                    return;
                }
                
                // Check all columns
                this.db.all("PRAGMA table_info(invoices)", (pragmaErr, columns) => {
                    if (pragmaErr) {
                        reject(pragmaErr);
                        return;
                    }
                    
                    const hasInvoiceType = columns.some(col => col.name === 'invoice_type');
                    
                    // Query yang lebih aman dan terpisah untuk menghindari duplikasi data
                    // Hanya menghitung data bulan berjalan untuk pendapatan
                    // Use conditional logic based on column existence
                    let sql;
                    let params;

                    // Isolasi multi-tenant: filter customers/invoices berdasar tenant aktif.
                    // (_tScope/_tId ditangkap di awal method, sebelum callback sqlite.)
                    const tCustW = _tScope ? ' WHERE tenant_id = ?' : '';   // subquery customers tanpa WHERE lain
                    const tCustA = _tScope ? ' AND tenant_id = ?' : '';      // subquery customers dgn WHERE lain
                    const tInvA = _tScope ? ' AND tenant_id = ?' : '';       // subquery invoices (semua sudah punya WHERE)
                    const ms = currentMonthStartStr + ' 00:00:00';
                    // Bangun params sesuai urutan '?' pada SQL (created_at & tenant_id berselang-seling).
                    const buildStatsParams = () => {
                        const P = [];
                        const addT = () => { if (_tScope) P.push(_tId); };
                        addT();               // total_customers
                        addT();               // active_customers
                        P.push(ms); addT();   // monthly_invoices
                        addT();               // voucher_invoices
                        P.push(ms); addT();   // paid_monthly_invoices
                        P.push(ms); addT();   // unpaid_monthly_invoices
                        addT();               // paid_voucher_invoices
                        addT();               // unpaid_voucher_invoices
                        P.push(ms); addT();   // monthly_revenue
                        addT();               // voucher_revenue
                        P.push(ms); addT();   // monthly_unpaid
                        addT();               // voucher_unpaid
                        return P;
                    };

                    if (hasInvoiceType) {
                        // Query dengan invoice_type column - OPTIMASI: gunakan created_at >= ? instead of DATE(created_at) untuk bisa pakai index
                        sql = `
                            SELECT 
                                (SELECT COUNT(*) FROM customers${tCustW}) as total_customers,
                                (SELECT COUNT(*) FROM customers WHERE (${require('./customerStatus').sqlIsSubscribed('status')})${tCustA}) as active_customers,
                                (SELECT COUNT(*) FROM invoices WHERE created_at >= ?${tInvA}) as monthly_invoices,
                                (SELECT COUNT(*) FROM invoices WHERE invoice_type = 'voucher'${tInvA}) as voucher_invoices,
                                (SELECT COUNT(*) FROM invoices WHERE created_at >= ? AND status = 'paid'${tInvA}) as paid_monthly_invoices,
                                (SELECT COUNT(*) FROM invoices WHERE created_at >= ? AND status = 'unpaid' AND (invoice_type != 'voucher' OR invoice_type IS NULL)${tInvA}) as unpaid_monthly_invoices,
                                (SELECT COUNT(*) FROM invoices WHERE invoice_type = 'voucher' AND status = 'paid'${tInvA}) as paid_voucher_invoices,
                                (SELECT COUNT(*) FROM invoices WHERE invoice_type = 'voucher' AND status = 'unpaid'${tInvA}) as unpaid_voucher_invoices,
                                (SELECT COALESCE(SUM(amount), 0) FROM invoices WHERE created_at >= ? AND status = 'paid' AND (invoice_type != 'voucher' OR invoice_type IS NULL)${tInvA}) as monthly_revenue,
                                (SELECT COALESCE(SUM(amount), 0) FROM invoices WHERE invoice_type = 'voucher' AND status = 'paid'${tInvA}) as voucher_revenue,
                                (SELECT COALESCE(SUM(amount), 0) FROM invoices WHERE created_at >= ? AND status = 'unpaid'${tInvA}) as monthly_unpaid,
                                (SELECT COALESCE(SUM(amount), 0) FROM invoices WHERE invoice_type = 'voucher' AND status = 'unpaid'${tInvA}) as voucher_unpaid
                        `;
                        params = buildStatsParams();
                    } else {
                        // Fallback query tanpa invoice_type (identify voucher by invoice_number pattern) - OPTIMASI: gunakan created_at >= ? instead of DATE()
                        sql = `
                            SELECT 
                                (SELECT COUNT(*) FROM customers${tCustW}) as total_customers,
                                (SELECT COUNT(*) FROM customers WHERE (${require('./customerStatus').sqlIsSubscribed('status')})${tCustA}) as active_customers,
                                (SELECT COUNT(*) FROM invoices WHERE created_at >= ?${tInvA}) as monthly_invoices,
                                (SELECT COUNT(*) FROM invoices WHERE (invoice_number LIKE 'INV-VCR-%' OR notes LIKE 'Voucher Hotspot%')${tInvA}) as voucher_invoices,
                                (SELECT COUNT(*) FROM invoices WHERE created_at >= ? AND status = 'paid'${tInvA}) as paid_monthly_invoices,
                                (SELECT COUNT(*) FROM invoices WHERE created_at >= ? AND status = 'unpaid' AND invoice_number NOT LIKE 'INV-VCR-%' AND notes NOT LIKE 'Voucher Hotspot%'${tInvA}) as unpaid_monthly_invoices,
                                (SELECT COUNT(*) FROM invoices WHERE (invoice_number LIKE 'INV-VCR-%' OR notes LIKE 'Voucher Hotspot%') AND status = 'paid'${tInvA}) as paid_voucher_invoices,
                                (SELECT COUNT(*) FROM invoices WHERE (invoice_number LIKE 'INV-VCR-%' OR notes LIKE 'Voucher Hotspot%') AND status = 'unpaid'${tInvA}) as unpaid_voucher_invoices,
                                (SELECT COALESCE(SUM(amount), 0) FROM invoices WHERE created_at >= ? AND status = 'paid' AND invoice_number NOT LIKE 'INV-VCR-%' AND notes NOT LIKE 'Voucher Hotspot%'${tInvA}) as monthly_revenue,
                                (SELECT COALESCE(SUM(amount), 0) FROM invoices WHERE (invoice_number LIKE 'INV-VCR-%' OR notes LIKE 'Voucher Hotspot%') AND status = 'paid'${tInvA}) as voucher_revenue,
                                (SELECT COALESCE(SUM(amount), 0) FROM invoices WHERE created_at >= ? AND status = 'unpaid'${tInvA}) as monthly_unpaid,
                                (SELECT COALESCE(SUM(amount), 0) FROM invoices WHERE (invoice_number LIKE 'INV-VCR-%' OR notes LIKE 'Voucher Hotspot%') AND status = 'unpaid'${tInvA}) as voucher_unpaid
                        `;
                        params = buildStatsParams();
                    }
                    
                    this.db.get(sql, params, (err, row) => {
                        if (err) {
                            reject(err);
                        } else {
                            // Pastikan semua nilai adalah angka dan tidak null
                            const stats = {
                                // Customer stats
                                total_customers: parseInt(row.total_customers) || 0,
                                active_customers: parseInt(row.active_customers) || 0,
                                
                                // Invoice counts by type
                                monthly_invoices: parseInt(row.monthly_invoices) || 0,
                                voucher_invoices: parseInt(row.voucher_invoices) || 0,
                                
                                // Paid invoices by type
                                paid_monthly_invoices: parseInt(row.paid_monthly_invoices) || 0,
                                paid_voucher_invoices: parseInt(row.paid_voucher_invoices) || 0,
                                
                                // Unpaid invoices by type
                                unpaid_monthly_invoices: parseInt(row.unpaid_monthly_invoices) || 0,
                                unpaid_voucher_invoices: parseInt(row.unpaid_voucher_invoices) || 0,
                                
                                // Revenue by type
                                monthly_revenue: parseFloat(row.monthly_revenue) || 0,
                                voucher_revenue: parseFloat(row.voucher_revenue) || 0,
                                
                                // Unpaid amounts by type
                                monthly_unpaid: parseFloat(row.monthly_unpaid) || 0,
                                voucher_unpaid: parseFloat(row.voucher_unpaid) || 0,
                                
                                // Legacy fields for backward compatibility
                                total_invoices: (parseInt(row.monthly_invoices) || 0) + (parseInt(row.voucher_invoices) || 0),
                                paid_invoices: (parseInt(row.paid_monthly_invoices) || 0) + (parseInt(row.paid_voucher_invoices) || 0),
                                unpaid_invoices: (parseInt(row.unpaid_monthly_invoices) || 0) + (parseInt(row.unpaid_voucher_invoices) || 0),
                                total_revenue: (parseFloat(row.monthly_revenue) || 0) + (parseFloat(row.voucher_revenue) || 0),
                                total_unpaid: (parseFloat(row.monthly_unpaid) || 0) + (parseFloat(row.voucher_unpaid) || 0)
                            };
                            
                            // Validasi logika: active_customers tidak boleh lebih dari total_customers
                            if (stats.active_customers > stats.total_customers) {
                                console.warn('Warning: Active customers count is higher than total customers. This indicates data inconsistency.');
                                // Set active_customers to total_customers as fallback
                                stats.active_customers = stats.total_customers;
                            }
                            
                            const finalizeStats = async () => {
                                try {
                                    const voucherInvoices = await this.getVoucherInvoices(currentMonthStartStr, currentMonthEndStr);
                                    const voucherStats = this.calculateVoucherStats(voucherInvoices);
                                    
                                    stats.voucher_summary = {
                                        total_vouchers: voucherStats.total_vouchers,
                                        recognized_vouchers: voucherStats.paid_vouchers,
                                        pending_vouchers: voucherStats.unpaid_vouchers,
                                        recognized_revenue: voucherStats.total_revenue,
                                        pending_revenue: voucherStats.unpaid_amount
                                    };
                                    
                                    stats.voucher_invoices = voucherStats.total_vouchers;
                                    stats.paid_voucher_invoices = voucherStats.paid_vouchers;
                                    stats.unpaid_voucher_invoices = voucherStats.unpaid_vouchers;
                                    stats.voucher_revenue = voucherStats.total_revenue;
                                    stats.voucher_unpaid = voucherStats.unpaid_amount;
                                    
                                    stats.total_invoices = (parseInt(row.monthly_invoices) || 0) + voucherStats.total_vouchers;
                                    stats.paid_invoices = (parseInt(row.paid_monthly_invoices) || 0) + voucherStats.paid_vouchers;
                                    stats.unpaid_invoices = (parseInt(row.unpaid_monthly_invoices) || 0) + voucherStats.unpaid_vouchers;
                                    stats.total_revenue = (parseFloat(row.monthly_revenue) || 0) + voucherStats.total_revenue;
                                    stats.total_unpaid = (parseFloat(row.monthly_unpaid) || 0) + voucherStats.unpaid_amount;
                                } catch (voucherErr) {
                                    logger.error(`Failed to compute voucher stats for dashboard: ${voucherErr.message}`);
                                    stats.voucher_summary = {
                                        total_vouchers: stats.voucher_invoices,
                                        recognized_vouchers: stats.paid_voucher_invoices,
                                        pending_vouchers: stats.unpaid_voucher_invoices,
                                        recognized_revenue: stats.voucher_revenue,
                                        pending_revenue: stats.voucher_unpaid
                                    };
                                }
                                try {
                                    const mNum = currentMonth + 1;
                                    const areaOpt = Array.isArray(options.areaIds) ? { areaIds: options.areaIds } : {};
                                    if (Array.isArray(options.areaIds)) {
                                        const areaScope = this._sqlCustomerInAreaIds('c', options.areaIds);
                                        const tenantSql = _tScope ? ' AND c.tenant_id = ?' : '';
                                        const countParams = _tScope ? [...areaScope.params, _tId] : [...areaScope.params];
                                        const counts = await new Promise((resolveCount, rejectCount) => {
                                            this.db.get(
                                                `SELECT COUNT(*) AS total_customers,
                                                        SUM(CASE WHEN ${require('./customerStatus').sqlIsSubscribed('c.status')} THEN 1 ELSE 0 END) AS active_customers
                                                 FROM customers c
                                                 WHERE ${areaScope.clause}${tenantSql}`,
                                                countParams,
                                                (countErr, countRow) => {
                                                    if (countErr) rejectCount(countErr);
                                                    else resolveCount(countRow || {});
                                                }
                                            );
                                        });
                                        stats.total_customers = parseInt(counts.total_customers, 10) || 0;
                                        stats.active_customers = parseInt(counts.active_customers, 10) || 0;
                                    }
                                    const mt = await this.getMonthlyTagihanTotals(mNum, currentYear, {
                                        scope: 'all',
                                        tenantId: _tId,
                                        ...areaOpt
                                    });
                                    stats.monthly_total_tagihan = mt.total_tagihan;
                                    stats.monthly_invoice_count_canonical = mt.count_total;
                                    stats.monthly_lunas_canonical = mt.total_lunas;
                                    stats.monthly_lunas_count_canonical = mt.count_lunas;
                                    stats.monthly_belum_lunas_canonical = mt.total_belum_lunas;
                                    stats.monthly_belum_lunas_count_canonical = mt.count_belum_lunas;
                                    /** Selaras kartu dashboard: unpaid bulan ini (bukan seluruh piutang). */
                                    stats.monthly_unpaid = mt.total_belum_lunas;
                                    stats.unpaid_monthly_invoices = mt.count_belum_lunas;
                                    const piutang = await this.getOutstandingUnpaidTotals({ tenantId: _tId, ...areaOpt });
                                    stats.outstanding_unpaid_total = piutang.total_unpaid;
                                    stats.outstanding_unpaid_count = piutang.count_unpaid;
                                } catch (tagErr) {
                                    console.warn('[billing] monthly_total_tagihan:', tagErr.message);
                                    stats.monthly_total_tagihan =
                                        (stats.monthly_revenue || 0) + (stats.monthly_unpaid || 0);
                                } finally {
                                    resolve(stats);
                                }
                            };
                            
                            finalizeStats();
                        }
                    });
                });
            });
        });
    }

    // Fungsi untuk membersihkan data duplikat dan memperbaiki konsistensi
    async cleanupDataConsistency() {
        return new Promise((resolve, reject) => {
            const cleanupQueries = [
                // 1. Hapus duplikat customers berdasarkan phone (keep yang terbaru)
                `DELETE FROM customers 
                 WHERE id NOT IN (
                     SELECT MAX(id) 
                     FROM customers 
                     GROUP BY phone
                 )`,
                
                // 2. Update status customers yang tidak valid (tapi jangan ubah 'register' / 'isolir')
                `UPDATE customers 
                 SET status = 'inactive' 
                 WHERE status NOT IN ('active', 'inactive', 'suspended', 'isolir', 'register')`,
                
                // 3. Update status invoices yang tidak valid
                `UPDATE invoices 
                 SET status = 'unpaid' 
                 WHERE status NOT IN ('paid', 'unpaid', 'cancelled')`,
                
                // 4. Pastikan amount invoice tidak null atau negatif
                `UPDATE invoices 
                 SET amount = 0 
                 WHERE amount IS NULL OR amount < 0`,
                
                // 5. Hapus invoices yang tidak memiliki customer
                `DELETE FROM invoices 
                 WHERE customer_id NOT IN (SELECT id FROM customers)`
            ];
            
            let completed = 0;
            const total = cleanupQueries.length;
            
            cleanupQueries.forEach((query, index) => {
                this.db.run(query, [], (err) => {
                    if (err) {
                        console.warn(`Cleanup query ${index + 1} failed:`, err.message);
                    }
                    
                    completed++;
                    if (completed === total) {
                        console.log('Data consistency cleanup completed');
                        resolve(true);
                    }
                });
            });
        });
    }

    // Fungsi untuk mendapatkan invoice berdasarkan type
    async getInvoicesByType(invoiceType = 'monthly', options = {}) {
        const _t = this._tenantWhere('i');
        let monthSql = '';
        const params = [invoiceType, ..._t.params];
        if (options.month) {
            monthSql = ` AND strftime('%Y-%m', i.created_at) = ?`;
            params.push(options.month);
        }
        let areaSql = '';
        if (Object.prototype.hasOwnProperty.call(options, 'area_ids')) {
            const areaScope = this._sqlCustomerInAreaIds('c', options.area_ids || []);
            areaSql = ` AND i.customer_id IS NOT NULL AND ${areaScope.clause}`;
            params.push(...areaScope.params);
        }
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, c.username as customer_username, c.name as customer_name, c.phone as customer_phone, c.address as customer_address,
                       p.name as package_name, p.speed as package_speed
                FROM invoices i
                LEFT JOIN customers c ON i.customer_id = c.id AND c.tenant_id = i.tenant_id
                LEFT JOIN packages p ON i.package_id = p.id AND p.tenant_id = i.tenant_id
                WHERE i.invoice_type = ?${_t.sql}${monthSql}${areaSql}
                ORDER BY i.created_at DESC
            `;
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // Fungsi untuk mendapatkan statistik berdasarkan invoice type
    async getInvoiceStatsByType(invoiceType = 'monthly', options = {}) {
        const _t = this._tenantWhere('i');
        let monthSql = '';
        const params = [invoiceType, ..._t.params];
        if (options.month) {
            monthSql = ` AND strftime('%Y-%m', i.created_at) = ?`;
            params.push(options.month);
        }
        let areaJoin = '';
        let areaSql = '';
        if (Object.prototype.hasOwnProperty.call(options, 'area_ids')) {
            const areaScope = this._sqlCustomerInAreaIds('c', options.area_ids || []);
            areaJoin = ' INNER JOIN customers c ON c.id = i.customer_id';
            areaSql = ` AND ${areaScope.clause}`;
            params.push(...areaScope.params);
        }
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    COUNT(*) as total_invoices,
                    COUNT(CASE WHEN i.status = 'paid' THEN 1 END) as paid_invoices,
                    COUNT(CASE WHEN i.status = 'unpaid' THEN 1 END) as unpaid_invoices,
                    COALESCE(SUM(i.amount), 0) as total_amount,
                    COALESCE(SUM(CASE WHEN i.status = 'paid' THEN i.amount ELSE 0 END), 0) as total_revenue,
                    COALESCE(SUM(CASE WHEN i.status = 'unpaid' THEN i.amount ELSE 0 END), 0) as total_unpaid
                FROM invoices i${areaJoin}
                WHERE i.invoice_type = ?${_t.sql}${monthSql}${areaSql}
            `;
            
            this.db.get(sql, params, (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve({
                        total_invoices: parseInt(row.total_invoices) || 0,
                        paid_invoices: parseInt(row.paid_invoices) || 0,
                        unpaid_invoices: parseInt(row.unpaid_invoices) || 0,
                        total_amount: parseFloat(row.total_amount) || 0,
                        total_revenue: parseFloat(row.total_revenue) || 0,
                        total_unpaid: parseFloat(row.total_unpaid) || 0
                    });
                }
            });
        });
    }

    // Voucher cleanup methods
    async cleanupExpiredVoucherInvoices() {
        return new Promise((resolve, reject) => {
            const cleanupEnabled = getSetting('voucher_cleanup.enabled', true);
            const expiryHours = parseInt(getSetting('voucher_cleanup.expiry_hours', '24'));
            const deleteInvoices = getSetting('voucher_cleanup.delete_expired_invoices', true);
            const logActions = getSetting('voucher_cleanup.log_cleanup_actions', true);
            
            if (!cleanupEnabled) {
                resolve({ success: true, message: 'Voucher cleanup disabled', cleaned: 0 });
                return;
            }
            
            // Calculate expiry time
            const expiryTime = new Date();
            expiryTime.setHours(expiryTime.getHours() - expiryHours);
            const expiryTimeStr = expiryTime.toISOString();
            
            if (logActions) {
                console.log(`🧹 Starting voucher cleanup for invoices older than ${expiryHours} hours (before ${expiryTimeStr})`);
            }
            
            // First, get expired invoices for logging
            const selectSql = `
                SELECT i.id, i.invoice_number, i.amount, i.created_at, i.status, c.name as customer_name
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                WHERE i.invoice_type = 'voucher' 
                AND i.status = 'unpaid' 
                AND i.created_at < ?
                ORDER BY i.created_at ASC
            `;
            
            this.db.all(selectSql, [expiryTimeStr], (err, expiredInvoices) => {
                if (err) {
                    reject(err);
                    return;
                }
                
                if (expiredInvoices.length === 0) {
                    if (logActions) {
                        console.log('✅ No expired voucher invoices found');
                    }
                    resolve({ success: true, message: 'No expired invoices found', cleaned: 0 });
                    return;
                }
                
                if (logActions) {
                    console.log(`📋 Found ${expiredInvoices.length} expired voucher invoices:`);
                    expiredInvoices.forEach(invoice => {
                        console.log(`   - ${invoice.invoice_number} (${invoice.customer_name}) - ${invoice.amount} - ${invoice.created_at}`);
                    });
                }
                
                if (deleteInvoices) {
                    // Delete expired invoices
                    const deleteSql = `
                        DELETE FROM invoices 
                        WHERE invoice_type = 'voucher' 
                        AND status = 'unpaid' 
                        AND created_at < ?
                    `;
                    
                    this.db.run(deleteSql, [expiryTimeStr], function(err) {
                        if (err) {
                            reject(err);
                        } else {
                            const deletedCount = this.changes;
                            if (logActions) {
                                console.log(`🗑️  Deleted ${deletedCount} expired voucher invoices`);
                            }
                            resolve({ 
                                success: true, 
                                message: `Cleaned up ${deletedCount} expired voucher invoices`,
                                cleaned: deletedCount,
                                expiredInvoices: expiredInvoices
                            });
                        }
                    });
                } else {
                    // Just mark as expired without deleting
                    const updateSql = `
                        UPDATE invoices 
                        SET notes = COALESCE(notes, '') || ' [EXPIRED - NOT DELETED]'
                        WHERE invoice_type = 'voucher' 
                        AND status = 'unpaid' 
                        AND created_at < ?
                    `;
                    
                    this.db.run(updateSql, [expiryTimeStr], function(err) {
                        if (err) {
                            reject(err);
                        } else {
                            const updatedCount = this.changes;
                            if (logActions) {
                                console.log(`🏷️  Marked ${updatedCount} expired voucher invoices as expired`);
                            }
                            resolve({ 
                                success: true, 
                                message: `Marked ${updatedCount} expired voucher invoices as expired`,
                                cleaned: updatedCount,
                                expiredInvoices: expiredInvoices
                            });
                        }
                    });
                }
            });
        });
    }
    
    async getExpiredVoucherInvoices() {
        return new Promise((resolve, reject) => {
            const expiryHours = parseInt(getSetting('voucher_cleanup.expiry_hours', '24'));
            
            const expiryTime = new Date();
            expiryTime.setHours(expiryTime.getHours() - expiryHours);
            const expiryTimeStr = expiryTime.toISOString();
            
            const sql = `
                SELECT i.id, i.invoice_number, i.amount, i.created_at, i.status, i.notes,
                       c.name as customer_name, c.phone as customer_phone
                FROM invoices i
                JOIN customers c ON i.customer_id = c.id
                WHERE i.invoice_type = 'voucher' 
                AND i.status = 'unpaid' 
                AND i.created_at < ?
                ORDER BY i.created_at ASC
            `;
            
            this.db.all(sql, [expiryTimeStr], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // Monthly summary methods
    async saveMonthlySummary(year, month, stats, notes = null) {
        return new Promise((resolve, reject) => {
            const sql = `
                INSERT OR REPLACE INTO monthly_summary (
                    year, month, total_customers, active_customers,
                    monthly_invoices, voucher_invoices,
                    paid_monthly_invoices, paid_voucher_invoices,
                    unpaid_monthly_invoices, unpaid_voucher_invoices,
                    monthly_revenue, voucher_revenue,
                    monthly_unpaid, voucher_unpaid,
                    total_revenue, total_unpaid, notes
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `;
            
            const params = [
                year, month,
                stats.total_customers || 0,
                stats.active_customers || 0,
                stats.monthly_invoices || 0,
                stats.voucher_invoices || 0,
                stats.paid_monthly_invoices || 0,
                stats.paid_voucher_invoices || 0,
                stats.unpaid_monthly_invoices || 0,
                stats.unpaid_voucher_invoices || 0,
                stats.monthly_revenue || 0,
                stats.voucher_revenue || 0,
                stats.monthly_unpaid || 0,
                stats.voucher_unpaid || 0,
                stats.total_revenue || 0,
                stats.total_unpaid || 0,
                notes
            ];
            
            this.db.run(sql, params, function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id: this.lastID, year, month });
                }
            });
        });
    }

    async getMonthlySummary(year, month) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT * FROM monthly_summary 
                WHERE year = ? AND month = ?
            `;
            
            this.db.get(sql, [year, month], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    async getAllMonthlySummaries(limit = 12) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT * FROM monthly_summary 
                ORDER BY year DESC, month DESC 
                LIMIT ?
            `;
            
            this.db.all(sql, [limit], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async generateMonthlySummary() {
        try {
            const now = new Date();
            const year = now.getFullYear();
            const month = now.getMonth() + 1; // JavaScript months are 0-based
            
            // Get current stats
            const stats = await this.getBillingStats();
            
            // Save to monthly summary
            const notes = `Summary generated on ${now.toISOString().split('T')[0]}`;
            const result = await this.saveMonthlySummary(year, month, stats, notes);
            
            logger.info(`Monthly summary saved for ${year}-${month}: ${JSON.stringify(stats)}`);
            
            return {
                success: true,
                message: `Monthly summary saved for ${year}-${month}`,
                year,
                month,
                stats,
                id: result.id
            };
        } catch (error) {
            logger.error('Error generating monthly summary:', error);
            throw error;
        }
    }

    // Auto reset monthly summary for all collectors and admin
    async performMonthlyReset() {
        try {
            const now = new Date();
            const currentYear = now.getFullYear();
            const currentMonth = now.getMonth() + 1;
            
            // Get previous month for saving summary
            const prevMonth = currentMonth === 1 ? 12 : currentMonth - 1;
            const prevYear = currentMonth === 1 ? currentYear - 1 : currentYear;
            
            logger.info(`🔄 Starting monthly reset for ${currentYear}-${currentMonth}`);
            
            // 1. Save admin monthly summary for previous month
            const adminStats = await this.getBillingStats();
            await this.saveMonthlySummary(prevYear, prevMonth, adminStats, `Auto-generated on ${now.toISOString().split('T')[0]}`);
            logger.info(`✅ Admin monthly summary saved for ${prevYear}-${prevMonth}`);
            
            // 2. Save collector monthly summaries for previous month
            const collectors = await this.getAllCollectors();
            for (const collector of collectors) {
                const collectorStats = {
                    total_payments: await this.getCollectorMonthlyPayments(collector.id, prevYear, prevMonth),
                    total_commission: await this.getCollectorMonthlyCommission(collector.id, prevYear, prevMonth),
                    payment_count: await this.getCollectorMonthlyCount(collector.id, prevYear, prevMonth)
                };
                
                await this.saveCollectorMonthlySummary(collector.id, prevYear, prevMonth, collectorStats);
                logger.info(`✅ Collector ${collector.name} monthly summary saved for ${prevYear}-${prevMonth}`);
            }
            
            // 3. Create collector_monthly_summary table if not exists
            await this.ensureCollectorMonthlySummaryTable();
            
            logger.info(`🎉 Monthly reset completed successfully for ${currentYear}-${currentMonth}`);
            
            return {
                success: true,
                message: `Monthly reset completed for ${currentYear}-${currentMonth}`,
                year: currentYear,
                month: currentMonth,
                previousYear: prevYear,
                previousMonth: prevMonth,
                collectorsProcessed: collectors.length
            };
            
        } catch (error) {
            logger.error('Error performing monthly reset:', error);
            throw error;
        }
    }

    // Ensure collector_monthly_summary table exists
    async ensureCollectorMonthlySummaryTable() {
        return new Promise((resolve, reject) => {
            this.db.run(`
                CREATE TABLE IF NOT EXISTS collector_monthly_summary (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collector_id INTEGER NOT NULL,
                    year INTEGER NOT NULL,
                    month INTEGER NOT NULL,
                    total_payments REAL NOT NULL DEFAULT 0,
                    total_commission REAL NOT NULL DEFAULT 0,
                    payment_count INTEGER NOT NULL DEFAULT 0,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    UNIQUE(collector_id, year, month)
                )
            `, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    }

    // Get all collectors
    async getAllCollectors(options = {}) {
        const tenantId = this._resolveTenantIdForRead(options && options.tenantId);
        const _t = tenantId != null
            ? this._tenantWhereExplicit(tenantId)
            : this._tenantWhere();
        return new Promise((resolve, reject) => {
            this.db.all('SELECT * FROM collectors WHERE status = "active"' + _t.sql, _t.params, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    // Mobile dashboard specific methods
    async getTotalCustomers() {
        const _t = this._tenantWhereClause();
        return new Promise((resolve, reject) => {
            const sql = `SELECT COUNT(*) as count FROM customers${_t.sql}`;
            this.db.get(sql, _t.params, (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row.count || 0);
                }
            });
        });
    }

    async getTotalInvoices() {
        const _t = this._tenantWhereClause();
        return new Promise((resolve, reject) => {
            const sql = `SELECT COUNT(*) as count FROM invoices${_t.sql}`;
            this.db.get(sql, _t.params, (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row.count || 0);
                }
            });
        });
    }

    async getTotalRevenue() {
        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            const sql = `SELECT SUM(amount) as total FROM invoices WHERE status = 'paid'${_t.sql}`;
            this.db.get(sql, _t.params, (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row.total || 0);
                }
            });
        });
    }

    async getPendingPayments() {
        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            const sql = `SELECT COUNT(*) as count FROM invoices WHERE status = 'unpaid'${_t.sql}`;
            this.db.get(sql, _t.params, (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row.count || 0);
                }
            });
        });
    }

    async getReportsStats() {
        // Tangkap konteks tenant SINKRON untuk seluruh subquery.
        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            try {
                // Get all stats in parallel with error handling for each query
                Promise.all([
                    // Active customers
                    new Promise((res, rej) => {
                        const { sqlIsActive } = require('./customerStatus');
                        this.db.get(
                            `SELECT COUNT(*) as count FROM customers WHERE ${sqlIsActive('status')}${_t.sql}`,
                            _t.params,
                            (err, row) => {
                                if (err) {
                                    console.error('Error getting active customers:', err);
                                    res(0);
                                } else {
                                    res(row?.count || 0);
                                }
                            }
                        );
                    }),
                    // Inactive customers
                    new Promise((res, rej) => {
                        const { sqlIsInactive } = require('./customerStatus');
                        this.db.get(`SELECT COUNT(*) as count FROM customers WHERE ${sqlIsInactive('status')}${_t.sql}`, _t.params, (err, row) => {
                            if (err) {
                                console.error('Error getting inactive customers:', err);
                                res(0);
                            } else {
                                res(row?.count || 0);
                            }
                        });
                    }),
                    // New customers this month
                    new Promise((res, rej) => {
                        this.db.get(`
                            SELECT COUNT(*) as count 
                            FROM customers 
                            WHERE strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now', 'localtime')${_t.sql}
                        `, _t.params, (err, row) => {
                            if (err) {
                                console.error('Error getting new customers this month:', err);
                                res(0);
                            } else {
                                res(row?.count || 0);
                            }
                        });
                    }),
                    // Invoices this month
                    new Promise((res, rej) => {
                        this.db.get(`
                            SELECT COUNT(*) as count 
                            FROM invoices 
                            WHERE strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now', 'localtime')${_t.sql}
                        `, _t.params, (err, row) => {
                            if (err) {
                                console.error('Error getting invoices this month:', err);
                                res(0);
                            } else {
                                res(row?.count || 0);
                            }
                        });
                    }),
                    // Paid invoices
                    new Promise((res, rej) => {
                        this.db.get(`SELECT COUNT(*) as count FROM invoices WHERE status = 'paid'${_t.sql}`, _t.params, (err, row) => {
                            if (err) {
                                console.error('Error getting paid invoices:', err);
                                res(0);
                            } else {
                                res(row?.count || 0);
                            }
                        });
                    }),
                    // Unpaid invoices
                    new Promise((res, rej) => {
                        this.db.get(`SELECT COUNT(*) as count FROM invoices WHERE status = 'unpaid'${_t.sql}`, _t.params, (err, row) => {
                            if (err) {
                                console.error('Error getting unpaid invoices:', err);
                                res(0);
                            } else {
                                res(row?.count || 0);
                            }
                        });
                    }),
                    // Successful payments
                    new Promise((res, rej) => {
                        this.db.get(`SELECT COUNT(*) as count FROM payments WHERE status = 'completed'${_t.sql}`, _t.params, (err, row) => {
                            if (err) {
                                console.error('Error getting successful payments:', err);
                                res(0);
                            } else {
                                res(row?.count || 0);
                            }
                        });
                    }),
                    // Failed payments
                    new Promise((res, rej) => {
                        this.db.get(`SELECT COUNT(*) as count FROM payments WHERE status = 'failed'${_t.sql}`, _t.params, (err, row) => {
                            if (err) {
                                console.error('Error getting failed payments:', err);
                                res(0);
                            } else {
                                res(row?.count || 0);
                            }
                        });
                    })
                ]).then(([
                    activeCustomers,
                    inactiveCustomers,
                    newCustomersThisMonth,
                    invoicesThisMonth,
                    paidInvoices,
                    unpaidInvoices,
                    successfulPayments,
                    failedPayments
                ]) => {
                    // Calculate retention rate
                    const totalCustomers = activeCustomers + inactiveCustomers;
                    const retentionRate = totalCustomers > 0 
                        ? Math.round((activeCustomers / totalCustomers) * 100) 
                        : 0;
                    
                    // Calculate payment rate
                    const totalInvoices = paidInvoices + unpaidInvoices;
                    const paymentRate = totalInvoices > 0 
                        ? Math.round((paidInvoices / totalInvoices) * 100) 
                        : 0;
                    
                    resolve({
                        activeCustomers: activeCustomers || 0,
                        inactiveCustomers: inactiveCustomers || 0,
                        newCustomersThisMonth: newCustomersThisMonth || 0,
                        invoicesThisMonth: invoicesThisMonth || 0,
                        paidInvoices: paidInvoices || 0,
                        unpaidInvoices: unpaidInvoices || 0,
                        successfulPayments: successfulPayments || 0,
                        failedPayments: failedPayments || 0,
                        retentionRate: retentionRate || 0,
                        paymentRate: paymentRate || 0
                    });
                }).catch((err) => {
                    console.error('Error in getReportsStats Promise.all:', err);
                    // Return default values instead of rejecting
                    resolve({
                        activeCustomers: 0,
                        inactiveCustomers: 0,
                        newCustomersThisMonth: 0,
                        invoicesThisMonth: 0,
                        paidInvoices: 0,
                        unpaidInvoices: 0,
                        successfulPayments: 0,
                        failedPayments: 0,
                        retentionRate: 0,
                        paymentRate: 0
                    });
                });
            } catch (error) {
                console.error('Error in getReportsStats:', error);
                // Return default values instead of rejecting
                resolve({
                    activeCustomers: 0,
                    inactiveCustomers: 0,
                    newCustomersThisMonth: 0,
                    invoicesThisMonth: 0,
                    paidInvoices: 0,
                    unpaidInvoices: 0,
                    successfulPayments: 0,
                    failedPayments: 0,
                    retentionRate: 0,
                    paymentRate: 0
                });
            }
        });
    }

    async getOverdueInvoices(limit = null) {
        return new Promise((resolve, reject) => {
            const _t = this._tenantWhere('i');
            let sql = `
                SELECT i.*, 
                       c.username, c.name as customer_name, c.phone as customer_phone,
                       m.hotspot_username as member_hotspot_username, m.name as member_name, m.phone as member_phone,
                       p.name as package_name,
                       CASE WHEN i.customer_id IS NOT NULL THEN 'customer' ELSE 'member' END as invoice_type_entity
                FROM invoices i
                LEFT JOIN customers c ON i.customer_id = c.id
                LEFT JOIN members m ON i.member_id = m.id
                LEFT JOIN packages p ON i.package_id = p.id
                LEFT JOIN member_packages mp ON i.package_id = mp.id
                WHERE i.status = 'unpaid' AND date(i.due_date) < date('now', 'localtime')${_t.sql}
                ORDER BY i.due_date ASC
            `;
            
            const params = [..._t.params];
            if (limit) {
                sql += ` LIMIT ?`;
                params.push(limit);
            }
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    _normalizeAreaIds(area_ids) {
        const raw = Array.isArray(area_ids) ? area_ids : (area_ids != null ? [area_ids] : []);
        return [...new Set(raw.map((id) => parseInt(id, 10)).filter((id) => Number.isFinite(id) && id > 0))];
    }

    /**
     * Filter daftar pelanggan by nama area (query ?area=).
     * Jika nama ada di tabel master `areas`, cocokkan `area_id` — sama dengan
     * hitungan di Manajemen Area. Teks `customers.area` hanya dipakai untuk
     * pelanggan tanpa area_id, atau nilai lama yang tidak ada di master.
     * Semua kolom pelanggan memakai alias + '.' agar aman di-rename c.→c_sub.
     */
    _sqlCustomerMatchesAreaFilter(alias, areaValue) {
        const col = alias ? `${alias}.` : '';
        const name = String(areaValue ?? '').trim();
        return {
            clause: `(
                ${col}area_id IN (
                    SELECT ar.id FROM areas ar
                    WHERE ar.tenant_id = ${col}tenant_id
                      AND LOWER(TRIM(ar.nama_area)) = LOWER(TRIM(?))
                )
                OR (
                    LOWER(TRIM(IFNULL(${col}area, ''))) = LOWER(TRIM(?))
                    AND (
                        ${col}area_id IS NULL
                        OR ${col}area_id = 0
                        OR NOT EXISTS (
                            SELECT 1 FROM areas ar
                            WHERE ar.tenant_id = ${col}tenant_id
                              AND LOWER(TRIM(ar.nama_area)) = LOWER(TRIM(?))
                        )
                    )
                )
            )`,
            params: [name, name, name]
        };
    }

    /**
     * Opsi filter Area / Desa: semua nama di Manajemen Area, plus teks pelanggan
     * yang tidak cocok nama/kode area master (data lama).
     */
    async getCustomerAreaFilterOptions(options = {}) {
        const tenantId = this._resolveTenantIdForRead(options.tenantId);
        const tLit = tenantId != null ? parseInt(tenantId, 10) : null;
        const tenantAreas = Number.isFinite(tLit) && tLit > 0 ? ` AND tenant_id = ${tLit}` : '';
        const tenantCust = Number.isFinite(tLit) && tLit > 0 ? ` AND c.tenant_id = ${tLit}` : '';
        const tenantAr = Number.isFinite(tLit) && tLit > 0 ? ` AND a.tenant_id = ${tLit}` : '';
        const sql = `
            SELECT nama_area FROM (
                SELECT TRIM(nama_area) AS nama_area
                FROM areas
                WHERE nama_area IS NOT NULL AND TRIM(nama_area) != ''
                  ${tenantAreas}
                UNION
                SELECT TRIM(c.area) AS nama_area
                FROM customers c
                WHERE c.area IS NOT NULL AND TRIM(c.area) != ''
                  ${tenantCust}
                  AND NOT EXISTS (
                      SELECT 1 FROM areas a
                      WHERE a.tenant_id = c.tenant_id
                        ${tenantAr}
                        AND (
                            LOWER(TRIM(a.nama_area)) = LOWER(TRIM(c.area))
                            OR (
                                TRIM(IFNULL(a.kode_area, '')) != ''
                                AND LOWER(TRIM(a.kode_area)) = LOWER(TRIM(c.area))
                            )
                        )
                  )
            )
            WHERE nama_area IS NOT NULL AND TRIM(nama_area) != ''
            ORDER BY nama_area COLLATE NOCASE
        `;
        return new Promise((resolve) => {
            this.db.all(sql, [], (err, rows) => {
                if (err) {
                    try { logger.warn('[billing] getCustomerAreaFilterOptions:', err.message); } catch (_) {}
                    resolve([]);
                    return;
                }
                resolve((rows || []).map((r) => r.nama_area).filter(Boolean));
            });
        });
    }

    _buildCustomersInAreasWhere(areaIds, alias = '') {
        const a = alias ? `${alias}.` : '';
        const placeholders = areaIds.map(() => '?').join(',');
        // Tangkap tenant sinkron — callback sqlite kehilangan AsyncLocalStorage.
        const tenantId = this._resolveTenantIdForRead();
        if (tenantId == null) {
            return { clause: '1=0', params: [] };
        }
        return {
            clause: `(
                ${a}tenant_id = ?
                AND (
                    ${a}area_id IN (${placeholders})
                    OR (
                        TRIM(IFNULL(${a}area, '')) != ''
                        AND EXISTS (
                            SELECT 1 FROM areas ar
                            WHERE ar.id IN (${placeholders})
                              AND ar.tenant_id = ${a}tenant_id
                              AND (
                                  LOWER(TRIM(IFNULL(ar.nama_area, ''))) = LOWER(TRIM(${a}area))
                                  OR (
                                      TRIM(IFNULL(ar.kode_area, '')) != ''
                                      AND LOWER(TRIM(ar.kode_area)) = LOWER(TRIM(${a}area))
                                  )
                              )
                        )
                    )
                )
            )`,
            params: [tenantId, ...areaIds, ...areaIds]
        };
    }

    /**
     * Update masal tanggal jatuh tempo (fix_date) per wilayah + sesuaikan invoice unpaid.
     */
    async bulkUpdateDueDateByAreas({ area_ids, due_day }) {
        const ids = this._normalizeAreaIds(area_ids);
        if (ids.length === 0) {
            throw new Error('Pilih minimal satu wilayah');
        }

        const normDay = Math.min(Math.max(parseInt(due_day, 10) || 15, 1), 28);
        const { clause, params: areaParams } = this._buildCustomersInAreasWhere(ids);

        return new Promise((resolve, reject) => {
            this.db.get(`SELECT COUNT(*) AS total FROM customers WHERE ${clause}`, areaParams, (err, countRow) => {
                if (err) return reject(err);

                const total = Number(countRow?.total || 0);
                const dbRef = this.db;

                this.db.serialize(() => {
                    this.db.run('BEGIN TRANSACTION');

                    this.db.run(
                        `UPDATE customers SET renewal_type = 'fix_date', fix_date = ? WHERE ${clause}`,
                        [normDay, ...areaParams],
                        function (uErr) {
                            if (uErr) {
                                dbRef.run('ROLLBACK');
                                return reject(uErr);
                            }

                            const updated = this.changes;
                            const failed = Math.max(0, total - updated);

                            const invoiceSql = `
                                UPDATE invoices SET due_date = date(
                                    CASE
                                        WHEN cast(strftime('%d','now','localtime') AS integer) <= ?
                                        THEN strftime('%Y-%m','now','localtime') || '-' || printf('%02d', ?)
                                        ELSE strftime('%Y-%m', date('now','localtime','start of month','+1 month')) || '-' || printf('%02d', ?)
                                    END
                                )
                                WHERE status = 'unpaid'
                                  AND customer_id IN (SELECT id FROM customers WHERE ${clause})
                            `;
                            const invoiceParams = [normDay, normDay, normDay, ...areaParams];

                            dbRef.run(invoiceSql, invoiceParams, function (iErr) {
                                if (iErr) {
                                    dbRef.run('ROLLBACK');
                                    return reject(iErr);
                                }

                                const invoicesUpdated = this.changes;
                                dbRef.run('COMMIT', (cErr) => {
                                    if (cErr) return reject(cErr);
                                    resolve({
                                        total,
                                        updated,
                                        failed,
                                        invoices_updated: invoicesUpdated,
                                        need_retry: failed > 0,
                                        due_day: normDay,
                                        area_ids: ids
                                    });
                                });
                            });
                        }
                    );
                });
            });
        });
    }

    /**
     * Update masal tanggal auto isolir per wilayah (kolom auto_suspension_day per pelanggan).
     */
    async bulkUpdateAutoIsolirDayByAreas({ area_ids, auto_suspension_day }) {
        const ids = this._normalizeAreaIds(area_ids);
        if (ids.length === 0) {
            throw new Error('Pilih minimal satu wilayah');
        }

        const normDay = Math.min(Math.max(parseInt(auto_suspension_day, 10) || 25, 1), 28);
        const { clause, params: areaParams } = this._buildCustomersInAreasWhere(ids);

        return new Promise((resolve, reject) => {
            this.db.get(`SELECT COUNT(*) AS total FROM customers WHERE ${clause}`, areaParams, (err, countRow) => {
                if (err) return reject(err);

                const total = Number(countRow?.total || 0);

                this.db.run(
                    `UPDATE customers SET auto_suspension_day = ? WHERE ${clause}`,
                    [normDay, ...areaParams],
                    function (uErr) {
                        if (uErr) return reject(uErr);

                        const updated = this.changes;
                        const failed = Math.max(0, total - updated);

                        resolve({
                            total,
                            updated,
                            failed,
                            need_retry: failed > 0,
                            auto_suspension_day: normDay,
                            area_ids: ids
                        });
                    }
                );
            });
        });
    }

    /**
     * Ringkasan tanggal auto isolir per pelanggan (setelah update massal per wilayah).
     */
    async getAutoIsolirScheduleSummary(area_ids) {
        const ids = this._normalizeAreaIds(area_ids);
        // Tangkap tenant sinkron sebelum callback sqlite.
        const tenantId = this._resolveTenantIdForRead();
        let whereClause = '';
        let areaParams = [];
        let joinWhereClause = '';
        if (ids.length > 0) {
            const built = this._buildCustomersInAreasWhere(ids);
            whereClause = `WHERE ${built.clause}`;
            areaParams = built.params;
            joinWhereClause = `WHERE ${this._buildCustomersInAreasWhere(ids, 'c').clause}`;
        } else if (tenantId != null) {
            whereClause = 'WHERE tenant_id = ?';
            areaParams = [tenantId];
            joinWhereClause = 'WHERE c.tenant_id = ?';
        } else {
            whereClause = 'WHERE 1=0';
            joinWhereClause = 'WHERE 1=0';
        }

        return new Promise((resolve, reject) => {
            const daySql = `
                SELECT auto_suspension_day AS day_value, COUNT(*) AS count
                FROM customers
                ${whereClause}
                GROUP BY auto_suspension_day
                ORDER BY count DESC, day_value ASC
            `;

            this.db.all(daySql, areaParams, (err, dayRows) => {
                if (err) return reject(err);

                const byAreaSql = `
                    SELECT
                        COALESCE(ar.nama_area, NULLIF(TRIM(c.area), ''), 'Tanpa wilayah') AS area_name,
                        c.auto_suspension_day AS day_value,
                        COUNT(*) AS count
                    FROM customers c
                    LEFT JOIN areas ar ON ar.id = c.area_id AND ar.tenant_id = c.tenant_id
                    ${joinWhereClause}
                    GROUP BY area_name, c.auto_suspension_day
                    ORDER BY area_name ASC, day_value ASC
                `;

                this.db.all(byAreaSql, areaParams, (aErr, areaRows) => {
                    if (aErr) return reject(aErr);

                    const listSql = `
                        SELECT
                            c.id,
                            c.username,
                            c.name,
                            COALESCE(ar.nama_area, NULLIF(TRIM(c.area), ''), '-') AS area_name,
                            c.auto_suspension_day
                        FROM customers c
                        LEFT JOIN areas ar ON ar.id = c.area_id AND ar.tenant_id = c.tenant_id
                        ${joinWhereClause}
                        ORDER BY area_name ASC, c.name ASC
                        LIMIT 500
                    `;

                    this.db.all(listSql, areaParams, (lErr, customers) => {
                        if (lErr) return reject(lErr);

                        const total = (dayRows || []).reduce((s, r) => s + Number(r.count || 0), 0);

                        resolve({
                            total,
                            area_ids: ids,
                            by_day: (dayRows || []).map((r) => ({
                                day_value: r.day_value,
                                count: Number(r.count || 0)
                            })),
                            by_area: (areaRows || []).map((r) => ({
                                area_name: r.area_name,
                                day_value: r.day_value,
                                count: Number(r.count || 0)
                            })),
                            customers: customers || []
                        });
                    });
                });
            });
        });
    }

    /**
     * Update masal siklus tagihan/isolir seluruh pelanggan + sesuaikan jatuh tempo invoice unpaid (fix_date).
     */
    async bulkUpdateCustomerBillingCycle({ renewal_type, billing_day, fix_date }) {
        return new Promise((resolve, reject) => {
            this.db.get('SELECT COUNT(*) AS total FROM customers', [], (err, countRow) => {
                if (err) return reject(err);

                const total = Number(countRow?.total || 0);
                let updateQuery;
                let params;
                let normFixDate = null;

                if (renewal_type === 'fix_date') {
                    normFixDate = Math.min(Math.max(parseInt(fix_date, 10) || 15, 1), 28);
                    updateQuery = 'UPDATE customers SET renewal_type = ?, fix_date = ?';
                    params = ['fix_date', normFixDate];
                } else {
                    const bDay = Math.min(Math.max(parseInt(billing_day, 10) || 30, 1), 365);
                    updateQuery = 'UPDATE customers SET renewal_type = ?, billing_day = ?';
                    params = ['renewal', bDay];
                }

                const dbRef = this.db;
                this.db.serialize(() => {
                    this.db.run('BEGIN TRANSACTION');

                    this.db.run(updateQuery, params, function (uErr) {
                        if (uErr) {
                            dbRef.run('ROLLBACK');
                            return reject(uErr);
                        }

                        const updated = this.changes;
                        const failed = Math.max(0, total - updated);

                        const done = (invoicesUpdated = 0) => {
                            dbRef.run('COMMIT', (cErr) => {
                                if (cErr) return reject(cErr);
                                resolve({
                                    total,
                                    updated,
                                    failed,
                                    invoices_updated: invoicesUpdated,
                                    need_retry: failed > 0,
                                    renewal_type: params[0],
                                    fix_date: normFixDate,
                                    billing_day: renewal_type === 'renewal' ? params[1] : null
                                });
                            });
                        };

                        if (renewal_type !== 'fix_date' || !normFixDate) {
                            return done(0);
                        }

                        const invoiceSql = `
                            UPDATE invoices SET due_date = date(
                                CASE
                                    WHEN cast(strftime('%d','now','localtime') AS integer) <= ?
                                    THEN strftime('%Y-%m','now','localtime') || '-' || printf('%02d', ?)
                                    ELSE strftime('%Y-%m', date('now','localtime','start of month','+1 month')) || '-' || printf('%02d', ?)
                                END
                            )
                            WHERE status = 'unpaid' AND customer_id IS NOT NULL
                        `;
                        dbRef.run(invoiceSql, [normFixDate, normFixDate, normFixDate], function (iErr) {
                            if (iErr) {
                                dbRef.run('ROLLBACK');
                                return reject(iErr);
                            }
                            done(this.changes);
                        });
                    });
                });
            });
        });
    }

    /** Semua tagihan belum lunas — dipakai isolir otomatis di tanggal tetap (mis. tgl 25). */
    async getUnpaidInvoicesForAutoSuspension(limit = null) {
        return new Promise((resolve, reject) => {
            // Tangkap tenant scope SINKRON sebelum callback sqlite (ALS hilang di callback).
            const _t = this._tenantWhere('i');
            let sql = `
                SELECT i.*, 
                       c.username, c.name as customer_name, c.phone as customer_phone,
                       m.hotspot_username as member_hotspot_username, m.name as member_name, m.phone as member_phone,
                       p.name as package_name,
                       CASE WHEN i.customer_id IS NOT NULL THEN 'customer' ELSE 'member' END as invoice_type_entity
                FROM invoices i
                LEFT JOIN customers c ON i.customer_id = c.id
                LEFT JOIN members m ON i.member_id = m.id
                LEFT JOIN packages p ON i.package_id = p.id
                LEFT JOIN member_packages mp ON i.package_id = mp.id
                WHERE i.status = 'unpaid'
                  AND IFNULL(c.master_origin, '') != 'copied'${_t.sql}
                ORDER BY i.due_date ASC
            `;

            const params = [..._t.params];
            if (limit) {
                sql += ` LIMIT ?`;
                params.push(limit);
            }

            this.db.all(sql, params, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
    }

    async getInvoicesByMemberAndDateRange(memberHotspotUsername, startDate, endDate) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT i.*, m.hotspot_username, m.name as member_name, m.phone as member_phone,
                       mp.name as package_name, mp.speed as package_speed
                FROM invoices i
                JOIN members m ON i.member_id = m.id
                LEFT JOIN member_packages mp ON i.package_id = mp.id
                WHERE m.hotspot_username = ? 
                AND i.created_at BETWEEN ? AND ?
                ORDER BY i.created_at DESC
            `;
            
            const params = [
                memberHotspotUsername,
                startDate.toISOString(),
                endDate.toISOString()
            ];
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    // Close database connection
    close() {
        if (this.db) {
            this.db.close((err) => {
                if (err) {
                    console.error('Error closing billing database:', err);
                } else {
                    console.log('Billing database connection closed');
                }
            });
        }
    }

    // Payment Gateway Methods
    async createOnlinePayment(invoiceId, gateway = null) {
        return new Promise(async (resolve, reject) => {
            try {
                // Get invoice details
                const invoice = await this.getInvoiceById(invoiceId);
                if (!invoice) {
                    throw new Error('Invoice not found');
                }

                // Get customer details
                const customer = await this.getCustomerById(invoice.customer_id);
                if (!customer) {
                    throw new Error('Customer not found');
                }

                // Prepare invoice data for payment gateway
                const paymentData = {
                    id: invoice.id,
                    invoice_number: invoice.invoice_number,
                    amount: invoice.amount,
                    customer_name: customer.name,
                    customer_phone: customer.phone,
                    customer_email: customer.email,
                    package_name: invoice.package_name,
                    package_id: invoice.package_id
                };

                // Create payment with selected gateway
                const paymentResult = await this.paymentGateway.createPayment(paymentData, gateway);

                // Save payment transaction to database
                const sql = `
                    INSERT INTO payment_gateway_transactions 
                    (invoice_id, gateway, order_id, payment_url, token, amount, status) 
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                `;

                const db = this.db;
                db.run(sql, [
                    invoiceId,
                    paymentResult.gateway,
                    paymentResult.order_id,
                    paymentResult.payment_url,
                    paymentResult.token,
                    invoice.amount,
                    'pending'
                ], (err) => {
                    if (err) {
                        reject(err);
                    } else {
                        // Update invoice with payment gateway info
                        const updateSql = `
                            UPDATE invoices 
                            SET payment_gateway = ?, payment_token = ?, payment_url = ?, payment_status = 'pending'
                            WHERE id = ?
                        `;

                        db.run(updateSql, [
                            paymentResult.gateway,
                            paymentResult.token,
                            paymentResult.payment_url,
                            invoiceId
                        ], (updateErr) => {
                            if (updateErr) {
                                reject(updateErr);
                            } else {
                                resolve(paymentResult);
                            }
                        });
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    // Create online payment with specific method (for customer choice)
    async createOnlinePaymentWithMethod(invoiceId, gateway = null, method = null, paymentType = 'invoice', customerPhoneOverride = null) {
        return new Promise(async (resolve, reject) => {
            try {
                // Get invoice details
                const invoice = await this.getInvoiceById(invoiceId);
                if (!invoice) {
                    throw new Error('Invoice not found');
                }

                // Get customer details
                const customer = await this.getCustomerById(invoice.customer_id);
                if (!customer) {
                    throw new Error('Customer not found');
                }

                // Prepare invoice data for payment gateway
                const paymentData = {
                    id: invoice.id,
                    invoice_number: invoice.invoice_number,
                    amount: invoice.amount,
                    customer_name: customer.name,
                    customer_phone: customerPhoneOverride || customer.phone,
                    customer_email: customer.email,
                    package_name: invoice.package_name,
                    package_id: invoice.package_id,
                    payment_method: method // Add specific method for Tripay
                };

                // Create payment with selected gateway and method
                const paymentResult = await this.paymentGateway.createPaymentWithMethod(paymentData, gateway, method, paymentType);

                // Save payment transaction to database
                const sql = `
                    INSERT INTO payment_gateway_transactions 
                    (invoice_id, gateway, order_id, payment_url, token, amount, status, payment_type) 
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                `;

                const db = this.db;
                db.run(sql, [
                    invoiceId,
                    paymentResult.gateway,
                    paymentResult.order_id,
                    paymentResult.payment_url,
                    paymentResult.token,
                    invoice.amount,
                    'pending',
                    method || 'all'
                ], (err) => {
                    if (err) {
                        reject(err);
                    } else {
                        // Update invoice with payment gateway info
                        const updateSql = `
                            UPDATE invoices 
                            SET payment_gateway = ?, payment_token = ?, payment_url = ?, payment_status = 'pending'
                            WHERE id = ?
                        `;

                        db.run(updateSql, [
                            paymentResult.gateway,
                            paymentResult.token,
                            paymentResult.payment_url,
                            invoiceId
                        ], (updateErr) => {
                            if (updateErr) {
                                reject(updateErr);
                            } else {
                                resolve(paymentResult);
                            }
                        });
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

async handlePaymentWebhook(payload, gateway) {
    return new Promise(async (resolve, reject) => {
        try {
            logger.info(`[WEBHOOK] Processing ${gateway} webhook:`, payload);

            // Normalize/parse from gateway
            const result = await this.paymentGateway.handleWebhook(payload, gateway);
            logger.info(`[WEBHOOK] Gateway result:`, result);

            // Find transaction by order_id
            const txSql = `
                SELECT * FROM payment_gateway_transactions
                WHERE order_id = ? AND gateway = ?
            `;

            this.db.get(txSql, [result.order_id, gateway], async (err, transaction) => {
                if (err) {
                    logger.error(`[WEBHOOK] Database error:`, err);
                    return reject(err);
                }

                // Fallback by invoice number
                if (!transaction) {
                    logger.warn(`[WEBHOOK] Transaction not found for order_id: ${result.order_id}`);
                    const invoiceNumber = (result.order_id || '').replace('INV-', '');
                    const fallbackSql = `
                        SELECT i.*
                        FROM invoices i
                        WHERE i.invoice_number = ?
                    `;
                    this.db.get(fallbackSql, [invoiceNumber], async (fbErr, invoice) => {
                        if (fbErr || !invoice) {
                            logger.error(`[WEBHOOK] Fallback search failed:`, fbErr);
                            return reject(new Error('Transaction and invoice not found'));
                        }
                        // Process direct payment with idempotency check
                        await this.processDirectPaymentWithIdempotency(invoice, result, gateway);
                        
                        // Immediate restore for fallback path - check if member or customer
                        const isMemberInvoice = invoice.member_id !== null && invoice.member_id !== undefined;
                        
                        try {
                            if (isMemberInvoice) {
                                // Handle member payment
                                const member = await this.getMemberById(invoice.member_id);
                                if (member && (member.status === 'isolir' || member.status === 'suspend')) {
                                    const memberInvoices = await this.getInvoices(member.hotspot_username || member.username);
                                    const unpaid = memberInvoices.filter(i => i.status === 'unpaid');
                                    if (unpaid.length === 0) {
                                        const serviceSuspension = require('./serviceSuspension');
                                        logger.info(`[WEBHOOK] Restoring member service (fallback) for ${member.name} (${member.hotspot_username})`);
                                        await serviceSuspension.restoreMemberService(member, `Payment via ${gateway} webhook (fallback)`);
                                    }
                                }
                            } else {
                                // Handle customer payment
                                const customer = await this.getCustomerById(invoice.customer_id);
                                const { shouldAutoRestoreCustomer } = require('../utils/customerSuspendReason');
                                if (shouldAutoRestoreCustomer(customer)) {
                                    const invoices = await this.getInvoicesByCustomer(customer.id);
                                    const unpaid = invoices.filter(i => i.status === 'unpaid');
                                    if (unpaid.length === 0) {
                                        const serviceSuspension = require('./serviceSuspension');
                                        await serviceSuspension.restoreCustomerService(customer);
                                    }
                                }
                            }
                        } catch (restoreErr) {
                            logger.error('[WEBHOOK] Immediate restore (fallback) failed:', restoreErr);
                        }
                        return resolve({ success: true, message: 'Payment processed via fallback method', invoice_id: invoice.id });
                    });
                    return; // stop here, fallback async handled
                }

                // Update transaction status
                const updateSql = `
                    UPDATE payment_gateway_transactions
                    SET status = ?, payment_type = ?, fraud_status = ?, updated_at = datetime('now','localtime')
                    WHERE id = ?
                `;
                this.db.run(updateSql, [
                    result.status,
                    result.payment_type || null,
                    result.fraud_status || null,
                    transaction.id
                ], async (updateErr) => {
                    if (updateErr) {
                        logger.error(`[WEBHOOK] Update transaction error:`, updateErr);
                        return reject(updateErr);
                    }

                    if (result.status !== 'success') {
                        logger.info(`[WEBHOOK] Payment status updated: ${result.status}`);
                        return resolve({ success: true, message: 'Payment status updated', status: result.status });
                    }

                    try {
                        logger.info(`[WEBHOOK] Processing successful payment for invoice: ${transaction.invoice_id}`);

                        // Check if payment already exists to prevent duplicates
                        const existingPaymentSql = `
                            SELECT id FROM payments 
                            WHERE invoice_id = ? AND reference_number = ? AND payment_method = 'online'
                        `;
                        
                        const existingPayment = await new Promise((resolve, reject) => {
                            this.db.get(existingPaymentSql, [transaction.invoice_id, result.order_id], (err, row) => {
                                if (err) reject(err);
                                else resolve(row);
                            });
                        });

                        if (existingPayment) {
                            logger.warn(`[WEBHOOK] Payment already exists for invoice ${transaction.invoice_id}, order ${result.order_id}. Skipping duplicate.`);
                            return resolve({ success: true, message: 'Payment already processed', duplicate: true });
                        }

                        // Mark invoice paid and record payment
                        await this.updateInvoiceStatus(transaction.invoice_id, 'paid', 'online');
                        const paymentData = {
                            invoice_id: transaction.invoice_id,
                            amount: result.amount || transaction.amount,
                            payment_method: 'online',
                            reference_number: result.order_id,
                            notes: `Payment via ${gateway} - ${result.payment_type || 'online'}`
                        };
                        await this.recordPayment(paymentData);

                        // Notify and restore
                        const invoice = await this.getInvoiceById(transaction.invoice_id);
                        const isMemberInvoice = invoice.member_id !== null && invoice.member_id !== undefined;
                        
                        if (isMemberInvoice) {
                            // Handle member payment
                            const member = await this.getMemberById(invoice.member_id);
                            if (member) {
                                try {
                                    // Send notification for member
                                    const memberForNotification = {
                                        name: member.name,
                                        phone: member.phone,
                                        username: member.hotspot_username || member.username
                                    };
                                    await this.sendPaymentSuccessNotification(memberForNotification, invoice);
                                } catch (notificationError) {
                                    logger.error(`[WEBHOOK] Failed send member notification:`, notificationError);
                                }
                                try {
                                    const refreshed = await this.getMemberById(invoice.member_id);
                                    if (refreshed && (refreshed.status === 'isolir' || refreshed.status === 'suspend')) {
                                        const memberInvoices = await this.getInvoices(refreshed.hotspot_username || refreshed.username);
                                        const unpaid = memberInvoices.filter(i => i.status === 'unpaid');
                                        if (unpaid.length === 0) {
                                            const serviceSuspension = require('./serviceSuspension');
                                            logger.info(`[WEBHOOK] Restoring member service for ${refreshed.name} (${refreshed.hotspot_username})`);
                                            await serviceSuspension.restoreMemberService(refreshed, 'Payment via webhook');
                                        }
                                    }
                                } catch (restoreErr) {
                                    logger.error('[WEBHOOK] Immediate member restore failed:', restoreErr);
                                }
                            } else {
                                logger.error(`[WEBHOOK] Member not found for invoice: ${transaction.invoice_id}`);
                            }
                        } else {
                            // Handle customer payment
                            const customer = await this.getCustomerById(invoice.customer_id);
                            if (customer) {
                                try {
                                    await this.sendPaymentSuccessNotification(customer, invoice);
                                } catch (notificationError) {
                                    logger.error(`[WEBHOOK] Failed send notification:`, notificationError);
                                }
                                try {
                                    const refreshed = await this.getCustomerById(invoice.customer_id);
                                    const { shouldAutoRestoreCustomer: shouldAutoRestore } = require('../utils/customerSuspendReason');
                                    if (shouldAutoRestore(refreshed)) {
                                        const invoices = await this.getInvoicesByCustomer(refreshed.id);
                                        const unpaid = invoices.filter(i => i.status === 'unpaid');
                                        if (unpaid.length === 0) {
                                            const serviceSuspension = require('./serviceSuspension');
                                            await serviceSuspension.restoreCustomerService(refreshed);
                                        }
                                    }
                                } catch (restoreErr) {
                                    logger.error('[WEBHOOK] Immediate restore failed:', restoreErr);
                                }
                            } else {
                                logger.error(`[WEBHOOK] Customer not found for invoice: ${transaction.invoice_id}`);
                            }
                        }

                        return resolve({ success: true, message: 'Payment processed successfully', invoice_id: transaction.invoice_id });
                    } catch (processingError) {
                        logger.error(`[WEBHOOK] Error in payment processing:`, processingError);
                        return resolve({ success: true, message: 'Payment processed successfully', invoice_id: transaction.invoice_id });
                    }
                });
            });
        } catch (error) {
            logger.error(`[WEBHOOK] Webhook processing error:`, error);
            reject(error);
        }
    });
    }

    async getFinancialReport(startDate, endDate, type = 'all', options = {}) {
        const { getTenantId, hasTenantContext } = require('./platform/tenantContext');
        const tenantId = options.tenantId != null
            ? options.tenantId
            : (hasTenantContext() ? getTenantId() : null);
        const tLit = tenantId;
        const tF = (a) => (tLit ? ` AND ${a}.tenant_id = ${tLit}` : '');
        const tPay = tF('p') + tF('i') + tF('c') + tF('col');
        const tPayM = tF('p') + tF('i') + tF('m') + tF('col');
        const tInc = tF('inc');
        const tGi = tF('gi');
        const tExp = tF('e');
        const reportOpts = { tenantId };

        return new Promise((resolve, reject) => {
            try {
                let sql = '';
                const params = [];
                
                if (type === 'income') {
                    // Laporan pemasukan dari pembayaran online, manual, dan kolektor
                    // Hanya menggunakan data dari payments untuk menghindari duplikasi dengan payment_gateway_transactions
                    sql = `
                        SELECT 
                            'income' as type,
                            p.payment_date as date,
                            p.amount as amount,
                            p.payment_method,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Kolektor - ', COALESCE(col.name, 'Unknown'))
                                WHEN p.payment_method = 'online' AND p.notes LIKE '%tripay%' THEN 'tripay'
                                WHEN p.payment_type = 'manual' THEN 'Manual Payment'
                                ELSE 'Direct Payment'
                            END as gateway_name,
                            i.invoice_number as invoice_number,
                            c.name as customer_name,
                            c.phone as customer_phone,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Pembayaran via kolektor ', COALESCE(col.name, 'Unknown'))
                                WHEN p.payment_method = 'online' AND p.notes LIKE '%tripay%' THEN p.notes
                                ELSE ''
                            END as description,
                            p.notes,
                            COALESCE(col.name, '') as collector_name,
                            COALESCE(p.commission_amount, 0) as commission_amount
                        FROM payments p
                        JOIN invoices i ON p.invoice_id = i.id
                        JOIN customers c ON i.customer_id = c.id
                        LEFT JOIN collectors col ON p.collector_id = col.id
                        WHERE DATE(p.payment_date) BETWEEN ? AND ?
                        AND p.payment_type IN ('direct', 'collector', 'online', 'manual')
                        AND i.customer_id IS NOT NULL${tPay}
                        
                        UNION ALL
                        
                        -- Member payments
                        SELECT 
                            'income' as type,
                            p.payment_date as date,
                            p.amount as amount,
                            p.payment_method,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Kolektor - ', COALESCE(col.name, 'Unknown'))
                                WHEN p.payment_method = 'online' AND p.notes LIKE '%tripay%' THEN 'tripay'
                                WHEN p.payment_type = 'manual' THEN 'Manual Payment'
                                ELSE 'Direct Payment'
                            END as gateway_name,
                            i.invoice_number as invoice_number,
                            m.name as customer_name,
                            m.phone as customer_phone,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Pembayaran via kolektor ', COALESCE(col.name, 'Unknown'))
                                WHEN p.payment_method = 'online' AND p.notes LIKE '%tripay%' THEN p.notes
                                ELSE ''
                            END as description,
                            p.notes,
                            COALESCE(col.name, '') as collector_name,
                            COALESCE(p.commission_amount, 0) as commission_amount
                        FROM payments p
                        JOIN invoices i ON p.invoice_id = i.id
                        JOIN members m ON i.member_id = m.id
                        LEFT JOIN collectors col ON p.collector_id = col.id
                        WHERE DATE(p.payment_date) BETWEEN ? AND ?
                        AND p.payment_type IN ('direct', 'collector', 'online', 'manual')
                        AND i.member_id IS NOT NULL${tPayM}
                        
                        UNION ALL
                        
                        SELECT 
                            'income' as type,
                            inc.income_date as date,
                            inc.amount as amount,
                            inc.payment_method,
                            CONCAT('Pendapatan - ', inc.category) as gateway_name,
                            '' as invoice_number,
                            '' as customer_name,
                            '' as customer_phone,
                            inc.description as description,
                            inc.notes,
                            '' as collector_name,
                            0 as commission_amount
                        FROM income inc
                        WHERE DATE(inc.income_date) BETWEEN ? AND ?${tInc}
                        
                        UNION ALL
                        
                        SELECT 
                            'income' as type,
                            gi.payment_date as date,
                            gi.total_amount as amount,
                            gi.payment_method,
                            'Invoice Penjualan' as gateway_name,
                            gi.invoice_number as invoice_number,
                            gi.customer_name as customer_name,
                            gi.customer_phone as customer_phone,
                            gi.notes as description,
                            gi.notes,
                            '' as collector_name,
                            0 as commission_amount
                        FROM goods_invoices gi
                        WHERE DATE(gi.payment_date) BETWEEN ? AND ?${tGi}
                        AND gi.status = 'paid'
                        
                        ORDER BY date DESC
                    `;
                    params.push(startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate);
                } else if (type === 'expense') {
                    // Laporan pengeluaran dari tabel expenses
                    sql = `
                        SELECT 
                            'expense' as type,
                            e.expense_date as date,
                            e.amount as amount,
                            e.payment_method,
                            e.category as gateway_name,
                            e.description as description,
                            e.notes as notes,
                            '' as invoice_number,
                            '' as customer_name,
                            '' as customer_phone,
                            '' as collector_name,
                            0 as commission_amount
                        FROM expenses e
                        WHERE DATE(e.expense_date) BETWEEN ? AND ?${tExp}
                        ORDER BY e.expense_date DESC
                    `;
                    params.push(startDate, endDate);
                } else {
                    // Laporan gabungan pemasukan dan pengeluaran
                    // Hanya menggunakan data dari payments untuk menghindari duplikasi dengan payment_gateway_transactions
                    sql = `
                        SELECT 
                            'income' as type,
                            p.payment_date as date,
                            p.amount as amount,
                            p.payment_method,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Kolektor - ', COALESCE(col.name, 'Unknown'))
                                WHEN p.payment_method = 'online' AND p.notes LIKE '%tripay%' THEN 'tripay'
                                WHEN p.payment_type = 'manual' THEN 'Manual Payment'
                                ELSE 'Direct Payment'
                            END as gateway_name,
                            i.invoice_number as invoice_number,
                            c.name as customer_name,
                            c.phone as customer_phone,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Pembayaran via kolektor ', COALESCE(col.name, 'Unknown'))
                                WHEN p.payment_method = 'online' AND p.notes LIKE '%tripay%' THEN p.notes
                                ELSE ''
                            END as description,
                            p.notes,
                            COALESCE(col.name, '') as collector_name,
                            COALESCE(p.commission_amount, 0) as commission_amount
                        FROM payments p
                        JOIN invoices i ON p.invoice_id = i.id
                        JOIN customers c ON i.customer_id = c.id
                        LEFT JOIN collectors col ON p.collector_id = col.id
                        WHERE DATE(p.payment_date) BETWEEN ? AND ?
                        AND p.payment_type IN ('direct', 'collector', 'online', 'manual')
                        AND i.customer_id IS NOT NULL${tPay}
                        
                        UNION ALL
                        
                        -- Member payments
                        SELECT 
                            'income' as type,
                            p.payment_date as date,
                            p.amount as amount,
                            p.payment_method,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Kolektor - ', COALESCE(col.name, 'Unknown'))
                                WHEN p.payment_method = 'online' AND p.notes LIKE '%tripay%' THEN 'tripay'
                                WHEN p.payment_type = 'manual' THEN 'Manual Payment'
                                ELSE 'Direct Payment'
                            END as gateway_name,
                            i.invoice_number as invoice_number,
                            m.name as customer_name,
                            m.phone as customer_phone,
                            CASE 
                                WHEN p.payment_type = 'collector' THEN CONCAT('Pembayaran via kolektor ', COALESCE(col.name, 'Unknown'))
                                WHEN p.payment_method = 'online' AND p.notes LIKE '%tripay%' THEN p.notes
                                ELSE ''
                            END as description,
                            p.notes,
                            COALESCE(col.name, '') as collector_name,
                            COALESCE(p.commission_amount, 0) as commission_amount
                        FROM payments p
                        JOIN invoices i ON p.invoice_id = i.id
                        JOIN members m ON i.member_id = m.id
                        LEFT JOIN collectors col ON p.collector_id = col.id
                        WHERE DATE(p.payment_date) BETWEEN ? AND ?
                        AND p.payment_type IN ('direct', 'collector', 'online', 'manual')
                        AND i.member_id IS NOT NULL${tPayM}
                        
                        UNION ALL
                        
                        SELECT 
                            'income' as type,
                            inc.income_date as date,
                            inc.amount as amount,
                            inc.payment_method,
                            CONCAT('Pendapatan - ', inc.category) as gateway_name,
                            '' as invoice_number,
                            '' as customer_name,
                            '' as customer_phone,
                            inc.description as description,
                            inc.notes,
                            '' as collector_name,
                            0 as commission_amount
                        FROM income inc
                        WHERE DATE(inc.income_date) BETWEEN ? AND ?${tInc}
                        
                        UNION ALL
                        
                        SELECT 
                            'income' as type,
                            gi.payment_date as date,
                            gi.total_amount as amount,
                            gi.payment_method,
                            'Invoice Penjualan' as gateway_name,
                            gi.invoice_number as invoice_number,
                            gi.customer_name as customer_name,
                            gi.customer_phone as customer_phone,
                            gi.notes as description,
                            gi.notes,
                            '' as collector_name,
                            0 as commission_amount
                        FROM goods_invoices gi
                        WHERE DATE(gi.payment_date) BETWEEN ? AND ?${tGi}
                        AND gi.status = 'paid'
                        
                        UNION ALL
                        
                        SELECT 
                            'expense' as type,
                            e.expense_date as date,
                            e.amount as amount,
                            e.payment_method,
                            e.category as gateway_name,
                            e.description as description,
                            e.notes as notes,
                            '' as invoice_number,
                            '' as customer_name,
                            '' as customer_phone,
                            '' as collector_name,
                            0 as commission_amount
                        FROM expenses e
                        WHERE DATE(e.expense_date) BETWEEN ? AND ?${tExp}
                        
                        ORDER BY date DESC
                    `;
                    params.push(startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate, startDate, endDate);
                }

                this.db.all(sql, params, async (err, rows) => {
                    if (err) {
                        reject(err);
                    } else {
                        try {
                            let transactions = Array.isArray(rows) ? [...rows] : [];
                            let voucherSummary = {
                                total_vouchers: 0,
                                recognized_vouchers: 0,
                                recognized_revenue: 0,
                                pending_vouchers: 0,
                                pending_revenue: 0
                            };
                            
                            if (type !== 'expense') {
                                const voucherInvoices = await this.getVoucherInvoices(startDate, endDate, reportOpts);
                                const voucherStats = this.calculateVoucherStats(voucherInvoices);
                                
                                voucherSummary = {
                                    total_vouchers: voucherStats.total_vouchers,
                                    recognized_vouchers: voucherStats.paid_vouchers,
                                    recognized_revenue: voucherStats.total_revenue,
                                    pending_vouchers: voucherStats.unpaid_vouchers,
                                    pending_revenue: voucherStats.unpaid_amount
                                };
                                
                                const voucherTransactions = this.buildVoucherTransactions(voucherInvoices);
                                if (voucherTransactions.length > 0) {
                                    transactions = transactions.concat(voucherTransactions);
                                }
                            }
                            
                            // Urutkan transaksi dari terbaru
                            transactions.sort((a, b) => {
                                const dateA = new Date(a.date || a.payment_date || 0).getTime();
                                const dateB = new Date(b.date || b.payment_date || 0).getTime();
                                return dateB - dateA;
                            });
                            
                            // Hitung total dan statistik
                            const totalIncome = transactions.filter(r => r.type === 'income')
                                .reduce((sum, r) => sum + (r.amount || 0), 0);
                            const totalExpense = transactions.filter(r => r.type === 'expense')
                                .reduce((sum, r) => sum + (r.amount || 0), 0);
                            const totalCommission = transactions.filter(r => r.type === 'income')
                                .reduce((sum, r) => sum + (r.commission_amount || 0), 0);
                            const netProfit = totalIncome - totalExpense;
                            
                            // Statistik per tipe pembayaran
                            const incomeByType = transactions.filter(r => r.type === 'income')
                                .reduce((acc, r) => {
                                    const gateway = r.gateway_name || 'Unknown';
                                    if (!acc[gateway]) {
                                        acc[gateway] = { count: 0, amount: 0, commission: 0 };
                                    }
                                    acc[gateway].count++;
                                    acc[gateway].amount += (r.amount || 0);
                                    acc[gateway].commission += (r.commission_amount || 0);
                                    return acc;
                                }, {});
                            
                            // Calculate profit and loss details
                            const profitLossData = await this.calculateProfitLoss(startDate, endDate, reportOpts);
                            
                            const result = {
                                transactions,
                                summary: {
                                    totalIncome,
                                    totalExpense,
                                    totalCommission,
                                    netProfit,
                                    transactionCount: transactions.length,
                                    incomeCount: transactions.filter(r => r.type === 'income').length,
                                    expenseCount: transactions.filter(r => r.type === 'expense').length,
                                    incomeByType
                                },
                                voucherSummary,
                                profitLossData,
                                dateRange: { startDate, endDate }
                            };
                            
                            resolve(result);
                        } catch (processError) {
                            reject(processError);
                        }
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    // Method untuk mengelola expenses
    async addExpense(expenseData) {
        const tenantIdForRow = this._resolveTenantIdForInsert(expenseData && expenseData.tenant_id);
        return new Promise((resolve, reject) => {
            const { amount, category, account_expenses, expense_date, payment_method, notes } = expenseData;
            
            const sql = `INSERT INTO expenses (description, amount, category, account_expenses, expense_date, payment_method, notes, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
            
            // Description dibuat dari account_expenses jika ada, atau dari category
            const description = account_expenses || category || '';
            
            this.db.run(sql, [description, amount, category, account_expenses || null, expense_date, payment_method || null, notes || null, tenantIdForRow], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id: this.lastID, tenant_id: tenantIdForRow, ...expenseData });
                }
            });
        });
    }

    async getExpenses(startDate = null, endDate = null, options = {}) {
        setImmediate(() => {
            this._syncExpenseCategoryAliases().catch(() => {});
        });
        const { getTenantId, hasTenantContext } = require('./platform/tenantContext');
        const tenantId = options.tenantId != null
            ? options.tenantId
            : (hasTenantContext() ? getTenantId() : null);
        return new Promise((resolve, reject) => {
            let sql = 'SELECT * FROM expenses';
            const params = [];
            const conds = [];
            if (tenantId != null) { conds.push('tenant_id = ?'); params.push(tenantId); }
            if (startDate && endDate) { conds.push('expense_date BETWEEN ? AND ?'); params.push(startDate, endDate); }
            if (conds.length) sql += ' WHERE ' + conds.join(' AND ');
            
            sql += ' ORDER BY expense_date DESC';
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    /**
     * Ringkasan nominal per kategori keuangan (semua kategori terdaftar + transaksi orphan).
     * type: 'income' | 'expense'
     */
    async getFinanceCategorySummary(type, startDate = null, endDate = null) {
        const catType = type === 'income' ? 'income' : 'expense';
        const table = catType === 'income' ? 'income' : 'expenses';
        const dateCol = catType === 'income' ? 'income_date' : 'expense_date';
        const _t = this._tenantWhere();
        const tLit = _t.sql ? parseInt(_t.params[0], 10) : null;

        const categories = await new Promise((resolve, reject) => {
            let catSql = 'SELECT name FROM finance_categories WHERE type = ?';
            const catParams = [catType];
            if (tLit) { catSql += ' AND tenant_id = ?'; catParams.push(tLit); }
            catSql += ' ORDER BY name COLLATE NOCASE';
            this.db.all(catSql, catParams, (err, rows) => (err ? reject(err) : resolve((rows || []).map((r) => r.name))));
        });

        let aggSql = `SELECT category, SUM(amount) as total, COUNT(*) as cnt FROM ${table}`;
        const params = [];
        const conds = [];
        if (tLit) conds.push(`tenant_id = ${tLit}`);
        if (startDate && endDate) {
            conds.push(`${dateCol} BETWEEN ? AND ?`);
            params.push(startDate, endDate);
        }
        if (conds.length) aggSql += ` WHERE ${conds.join(' AND ')}`;
        aggSql += ' GROUP BY category';

        const aggregates = await new Promise((resolve, reject) => {
            this.db.all(aggSql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
        });

        const aggMap = {};
        for (const row of aggregates) {
            const canonical = this._canonicalFinanceCategoryName(catType, row.category);
            const key = String(canonical || '').trim().toLowerCase();
            if (!key) continue;
            if (!aggMap[key]) {
                aggMap[key] = { total: 0, count: 0, displayName: canonical };
            }
            aggMap[key].total += Number(row.total) || 0;
            aggMap[key].count += Number(row.cnt) || 0;
        }

        const seenCatKeys = new Set();
        const rows = [];
        for (const name of categories) {
            const displayName = this._canonicalFinanceCategoryName(catType, name);
            const key = String(displayName || '').trim().toLowerCase();
            if (!key || seenCatKeys.has(key)) continue;
            seenCatKeys.add(key);
            const agg = aggMap[key];
            rows.push({
                name: displayName,
                total: agg ? agg.total : 0,
                count: agg ? agg.count : 0
            });
        }

        for (const [key, agg] of Object.entries(aggMap)) {
            if (seenCatKeys.has(key)) continue;
            rows.push({
                name: agg.displayName || key,
                total: agg.total,
                count: agg.count,
                orphan: true
            });
        }

        rows.sort((a, b) => String(a.name).localeCompare(String(b.name), 'id'));

        const grandTotal = Object.values(aggMap).reduce((s, a) => s + (a.total || 0), 0);
        const transactionCount = Object.values(aggMap).reduce((s, a) => s + (a.count || 0), 0);

        return { rows, grandTotal, transactionCount };
    }

    async updateExpense(id, expenseData) {
        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            const { amount, category, account_expenses, expense_date, payment_method, notes } = expenseData;
            
            const sql = `UPDATE expenses SET description = ?, amount = ?, category = ?, account_expenses = ?, expense_date = ?, payment_method = ?, notes = ?, updated_at = datetime('now','localtime') WHERE id = ?${_t.sql}`;
            
            // Description dibuat dari account_expenses jika ada, atau dari category
            const description = account_expenses || category || '';
            
            this.db.run(sql, [description, amount, category, account_expenses || null, expense_date, payment_method || null, notes || null, id, ..._t.params], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, ...expenseData });
                }
            });
        });
    }

    async deleteExpense(id) {
        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            const sql = `DELETE FROM expenses WHERE id = ?${_t.sql}`;
            
            this.db.run(sql, [id, ..._t.params], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, deleted: true });
                }
            });
        });
    }

    // Method untuk menghitung data laba rugi dengan rincian
    async calculateProfitLoss(startDate, endDate, options = {}) {
        const { getTenantId, hasTenantContext } = require('./platform/tenantContext');
        const tenantId = options.tenantId != null
            ? options.tenantId
            : (hasTenantContext() ? getTenantId() : null);
        const tLit = tenantId;
        const tF = (a) => (tLit ? ` AND ${a}.tenant_id = ${tLit}` : '');
        const tPay = tF('p') + tF('i');
        const tPayM = tF('p') + tF('i');
        const scopeOpts = { tenantId };

        return new Promise(async (resolve, reject) => {
            try {
                const voucherInvoices = await this.getVoucherInvoices(startDate, endDate, scopeOpts);
                const voucherStats = this.calculateVoucherStats(voucherInvoices);
                
                // 3. Pendapatan dari Invoice Penjualan (Goods Invoices)
                let goodsInvoiceTotal = 0;
                try {
                    const goodsInvoices = await new Promise((res, rej) => {
                        const tGi = scopeOpts.tenantId != null ? ` AND tenant_id = ${scopeOpts.tenantId}` : '';
                        this.db.all(`SELECT SUM(total_amount) as total FROM goods_invoices WHERE status = 'paid' AND DATE(payment_date) BETWEEN ? AND ?${tGi}`, [startDate, endDate], (err, row) => {
                            if (err) res([{ total: 0 }]); else res(row);
                        });
                    });
                    goodsInvoiceTotal = goodsInvoices[0]?.total || 0;
                } catch(e) {
                    console.log("[calculateProfitLoss] No goods_invoices table or error:", e.message);
                }

                // 4. Pendapatan lain-lain dari Manajemen Pendapatan
                const incomes = await this.getIncomes(startDate, endDate, scopeOpts);
                const otherIncomeTotal = incomes.reduce((sum, inc) => sum + (inc.amount || 0), 0);
                
                // Group incomes by category
                const incomesByCategory = incomes.reduce((acc, inc) => {
                    const category = inc.category || 'Lainnya';
                    if (!acc[category]) {
                        acc[category] = 0;
                    }
                    acc[category] += (inc.amount || 0);
                    return acc;
                }, {});

                // 5. Pengeluaran dengan rincian
                const expenses = await this.getExpenses(startDate, endDate, scopeOpts);
                
                // Group expenses by category and account_expenses
                const expensesByCategory = expenses.reduce((acc, exp) => {
                    const category = exp.category || 'Lainnya';
                    const account = exp.account_expenses || 'Tidak Diketahui';
                    
                    if (!acc[category]) {
                        acc[category] = {};
                    }
                    if (!acc[category][account]) {
                        acc[category][account] = 0;
                    }
                    acc[category][account] += (exp.amount || 0);
                    return acc;
                }, {});
                
                // Calculate total expenses by category
                const expensesTotalByCategory = {};
                Object.keys(expensesByCategory).forEach(category => {
                    expensesTotalByCategory[category] = Object.values(expensesByCategory[category])
                        .reduce((sum, amount) => sum + amount, 0);
                });
                
                // 1. Pendapatan Bulanan Pembayaran Pelanggan (bukan voucher)
                // Check if invoice_type column exists
                this.db.all("PRAGMA table_info(invoices)", (pragmaErr, columns) => {
                    if (pragmaErr) {
                        reject(pragmaErr);
                        return;
                    }
                    
                    try {
                        const hasInvoiceType = columns.some(col => col.name === 'invoice_type');
                        
                        // Separate queries for PPPoE and Member payments
                        let pppoePaymentSql, memberPaymentSql;
                        if (hasInvoiceType) {
                            pppoePaymentSql = `
                                SELECT SUM(p.amount) as total
                                FROM payments p
                                JOIN invoices i ON p.invoice_id = i.id
                                WHERE DATE(p.payment_date) BETWEEN ? AND ?
                                AND p.payment_type IN ('direct', 'collector', 'online', 'manual')
                                AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)
                                AND i.invoice_number NOT LIKE 'VCHR-%'
                                AND i.customer_id IS NOT NULL${tPay}
                                AND i.member_id IS NULL
                            `;
                            memberPaymentSql = `
                                SELECT SUM(p.amount) as total
                                FROM payments p
                                JOIN invoices i ON p.invoice_id = i.id
                                WHERE DATE(p.payment_date) BETWEEN ? AND ?
                                AND p.payment_type IN ('direct', 'collector', 'online', 'manual')
                                AND (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)
                                AND i.invoice_number NOT LIKE 'VCHR-%'
                                AND i.member_id IS NOT NULL${tPayM}
                                AND i.customer_id IS NULL
                            `;
                        } else {
                            // If invoice_type column doesn't exist, filter by invoice_number pattern
                            pppoePaymentSql = `
                                SELECT SUM(p.amount) as total
                                FROM payments p
                                JOIN invoices i ON p.invoice_id = i.id
                                WHERE DATE(p.payment_date) BETWEEN ? AND ?
                                AND p.payment_type IN ('direct', 'collector', 'online', 'manual')
                                AND i.invoice_number NOT LIKE 'VCHR-%'
                                AND i.customer_id IS NOT NULL${tPay}
                                AND i.member_id IS NULL
                            `;
                            memberPaymentSql = `
                                SELECT SUM(p.amount) as total
                                FROM payments p
                                JOIN invoices i ON p.invoice_id = i.id
                                WHERE DATE(p.payment_date) BETWEEN ? AND ?
                                AND p.payment_type IN ('direct', 'collector', 'online', 'manual')
                                AND i.invoice_number NOT LIKE 'VCHR-%'
                                AND i.member_id IS NOT NULL${tPayM}
                                AND i.customer_id IS NULL
                            `;
                        }
                        
                        // Get PPPoE payment total
                        this.db.get(pppoePaymentSql, [startDate, endDate], (err, pppoeRow) => {
                            if (err) {
                                reject(err);
                                return;
                            }
                            
                            const pppoePaymentTotal = pppoeRow?.total || 0;
                            console.log(`[calculateProfitLoss] PPPoE Payment Total: ${pppoePaymentTotal}, Date Range: ${startDate} to ${endDate}`);
                            
                            // Get Member payment total
                            this.db.get(memberPaymentSql, [startDate, endDate], (err, memberRow) => {
                                if (err) {
                                    reject(err);
                                    return;
                                }
                                
                                const memberPaymentTotal = memberRow?.total || 0;
                                console.log(`[calculateProfitLoss] Member Payment Total: ${memberPaymentTotal}, Date Range: ${startDate} to ${endDate}`);
                                const monthlyPaymentTotal = pppoePaymentTotal + memberPaymentTotal;
                                const voucherRevenue = voucherStats.total_revenue || 0;
                                const totalRevenue = monthlyPaymentTotal + voucherRevenue + goodsInvoiceTotal + otherIncomeTotal;
                                const totalExpenses = expenses.reduce((sum, exp) => sum + (exp.amount || 0), 0);
                                const netProfit = totalRevenue - totalExpenses;
                                
                                resolve({
                                    revenue: {
                                        pppoePayment: pppoePaymentTotal,
                                        memberPayment: memberPaymentTotal,
                                        monthlyPayment: monthlyPaymentTotal, // Keep for backward compatibility
                                        voucher: voucherRevenue,
                                        goodsInvoice: goodsInvoiceTotal,
                                        otherIncome: otherIncomeTotal,
                                        byCategory: incomesByCategory,
                                        total: totalRevenue
                                    },
                                    expenses: {
                                        byCategory: expensesByCategory,
                                        totalByCategory: expensesTotalByCategory,
                                        total: totalExpenses
                                    },
                                    netProfit: netProfit
                                });
                            });
                        });
                    } catch (error) {
                        reject(error);
                    }
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    /** Kolom penautan pemasukan otomatis dari setoran kolektor / transfer kantor. */
    async _ensureIncomeSourceColumns() {
        if (this._incomeSourceColumnsEnsured) return;
        await new Promise((resolve) => {
            this.db.run('ALTER TABLE income ADD COLUMN source_type TEXT', (err) => {
                if (err && !String(err.message || '').toLowerCase().includes('duplicate')) {
                    try {
                        logger.warn('[billing] income.source_type:', err.message);
                    } catch (_) {}
                }
                resolve();
            });
        });
        await new Promise((resolve) => {
            this.db.run('ALTER TABLE income ADD COLUMN source_id INTEGER', (err) => {
                if (err && !String(err.message || '').toLowerCase().includes('duplicate')) {
                    try {
                        logger.warn('[billing] income.source_id:', err.message);
                    } catch (_) {}
                }
                this._incomeSourceColumnsEnsured = true;
                resolve();
            });
        });
        await new Promise((resolve) => {
            this.db.run(
                `CREATE UNIQUE INDEX IF NOT EXISTS idx_income_source
                 ON income(source_type, source_id)
                 WHERE source_type IS NOT NULL AND source_id IS NOT NULL`,
                () => resolve()
            );
        });
    }

    /** Pastikan kategori pemasukan Kolektor & Kantor ada di finance_categories. */
    async ensureCollectorKantorIncomeCategories() {
        await this._dedupeFinanceCategories();
        await this._syncExpenseCategoryAliases();
        const tenantIdForRow = this._resolveTenantIdForInsert();
        for (const name of ['Kolektor', 'Kantor']) {
            await new Promise((resolve) => {
                this.db.run(
                    `INSERT INTO finance_categories (type, name, subcategories, tenant_id)
                     SELECT 'income', ?, NULL, ?
                     WHERE NOT EXISTS (
                         SELECT 1 FROM finance_categories
                         WHERE type = 'income' AND LOWER(TRIM(name)) = LOWER(TRIM(?))
                           AND tenant_id = ?
                     )`,
                    [name, tenantIdForRow, name, tenantIdForRow],
                    () => resolve()
                );
            });
        }
    }

    /** Nama kanonik kategori keuangan (hindari duplikat beda kapitalisasi / alias). */
    _canonicalFinanceCategoryName(type, rawName) {
        const key = String(rawName || '').trim().toLowerCase();
        if (!key) return rawName;
        if (type === 'income') {
            const incomeMap = { kantor: 'Kantor', kolektor: 'Kolektor' };
            if (incomeMap[key]) return incomeMap[key];
            const trimmed = String(rawName).trim();
            if (trimmed === trimmed.toUpperCase() && trimmed.length > 1) {
                return trimmed.charAt(0) + trimmed.slice(1).toLowerCase();
            }
            return trimmed;
        }
        const expenseAliases = {
            kerjasama: COLLECTOR_COMMISSION_EXPENSE_CATEGORY,
            'bayar kerjasama': COLLECTOR_COMMISSION_EXPENSE_CATEGORY,
            'bayar internet': 'Bayar Internet',
            'bandwith internet': 'Bayar Internet',
            'bandwidth internet': 'Bayar Internet',
            'operasional harian': 'Operasional Harian',
            'ops harian': 'Operasional Harian',
            'bayar gaji': 'Bayar Gaji',
            'gaji karyawan': 'Bayar Gaji',
            'haji karyawan': 'Bayar Gaji'
        };
        if (expenseAliases[key]) return expenseAliases[key];
        return String(rawName).trim();
    }

    /** Gabung alias kategori pengeluaran dari restore/legacy ke nama kanonik. */
    async _syncExpenseCategoryAliases() {
        await this._syncNamedExpenseCategoryAliases(
            COLLECTOR_COMMISSION_EXPENSE_CATEGORY,
            ['kerjasama', 'bayar kerjasama'],
            '.expense_category_kerjasama_sync_v1'
        );
        await this._syncNamedExpenseCategoryAliases(
            'Bayar Internet',
            ['bayar internet', 'bandwith internet', 'bandwidth internet'],
            '.expense_category_bayar_internet_sync_v1'
        );
        await this._syncNamedExpenseCategoryAliases(
            'Operasional Harian',
            ['operasional harian', 'ops harian'],
            '.expense_category_ops_harian_sync_v1'
        );
        await this._syncNamedExpenseCategoryAliases(
            'Bayar Gaji',
            ['bayar gaji', 'gaji karyawan', 'haji karyawan'],
            '.expense_category_bayar_gaji_sync_v1'
        );
    }

    /**
     * Samakan nama kategori pengeluaran dari alias restore/legacy ke nama kanonik.
     * @param {string} canonical
     * @param {string[]} aliasKeys lower-case names
     * @param {string} flagFile relative flag under data/
     */
    async _syncNamedExpenseCategoryAliases(canonical, aliasKeys, flagFile) {
        const flagPath = path.join(path.dirname(this.dbPath), flagFile);
        if (fs.existsSync(flagPath)) return;

        const placeholders = aliasKeys.map(() => '?').join(', ');

        await new Promise((resolve, reject) => {
            this.db.run(
                `UPDATE expenses SET
                    category = ?,
                    description = CASE
                        WHEN TRIM(IFNULL(description,'')) = ''
                          OR LOWER(TRIM(description)) IN (${placeholders})
                        THEN ?
                        ELSE description
                    END,
                    account_expenses = CASE
                        WHEN account_expenses IS NOT NULL
                          AND LOWER(TRIM(account_expenses)) IN (${placeholders})
                        THEN ?
                        ELSE account_expenses
                    END,
                    updated_at = datetime('now','localtime')
                 WHERE LOWER(TRIM(category)) IN (${placeholders})
                    OR LOWER(TRIM(IFNULL(account_expenses,''))) IN (${placeholders})`,
                [canonical, ...aliasKeys, canonical, ...aliasKeys, canonical, ...aliasKeys, ...aliasKeys],
                (err) => (err ? reject(err) : resolve())
            );
        });

        const aliasRows = await new Promise((resolve, reject) => {
            this.db.all(
                `SELECT id, name FROM finance_categories
                 WHERE type = 'expense' AND LOWER(TRIM(name)) IN (${placeholders})
                 ORDER BY id`,
                aliasKeys,
                (err, rows) => (err ? reject(err) : resolve(rows || []))
            );
        });

        if (aliasRows.length === 0) {
            const tenantIdForRow = this._resolveTenantIdForInsert();
            await new Promise((resolve) => {
                this.db.run(
                    `INSERT INTO finance_categories (type, name, subcategories, tenant_id) VALUES ('expense', ?, NULL, ?)`,
                    [canonical, tenantIdForRow],
                    () => resolve()
                );
            });
        } else {
            const winner = aliasRows.find((r) => r.name === canonical) || aliasRows[0];
            if (winner.name !== canonical) {
                await new Promise((resolve, reject) => {
                    this.db.run(
                        `UPDATE finance_categories SET name = ?, updated_at = datetime('now','localtime') WHERE id = ?`,
                        [canonical, winner.id],
                        (err) => (err ? reject(err) : resolve())
                    );
                });
            }
            for (const row of aliasRows) {
                if (row.id === winner.id) continue;
                await new Promise((resolve, reject) => {
                    this.db.run('DELETE FROM finance_categories WHERE id = ?', [row.id], (err) =>
                        err ? reject(err) : resolve()
                    );
                });
            }
        }

        try {
            fs.writeFileSync(flagPath, new Date().toISOString(), 'utf8');
        } catch (_) {}
    }

    /** Hapus/gabung kategori finance_categories duplikat (case-insensitive). */
    async _dedupeFinanceCategories() {
        const flagPath = path.join(path.dirname(this.dbPath), '.finance_categories_dedupe_v1');
        if (fs.existsSync(flagPath)) return;

        const rows = await new Promise((resolve, reject) => {
            this.db.all(
                'SELECT id, type, name FROM finance_categories ORDER BY type, id',
                [],
                (err, r) => (err ? reject(err) : resolve(r || []))
            );
        });

        const groups = {};
        for (const row of rows) {
            const key = `${row.type}::${String(row.name || '').trim().toLowerCase()}`;
            if (!groups[key]) groups[key] = [];
            groups[key].push(row);
        }

        for (const items of Object.values(groups)) {
            if (items.length <= 1) continue;

            const type = items[0].type;
            const table = type === 'income' ? 'income' : 'expenses';
            const canonical = this._canonicalFinanceCategoryName(type, items[0].name);

            let winner = items.find((i) => i.name === canonical);
            if (!winner) {
                winner = items.reduce((best, item) => {
                    if (!best) return item;
                    const score = (name) => {
                        let s = 0;
                        if (name === canonical) s += 100;
                        if (name !== name.toUpperCase()) s += 10;
                        return s;
                    };
                    return score(item.name) > score(best.name) ? item : best;
                }, null);
            }

            if (winner.name !== canonical) {
                await new Promise((resolve, reject) => {
                    this.db.run(
                        'UPDATE finance_categories SET name = ?, updated_at = datetime(\'now\',\'localtime\') WHERE id = ?',
                        [canonical, winner.id],
                        (err) => (err ? reject(err) : resolve())
                    );
                });
                winner = { ...winner, name: canonical };
            }

            for (const item of items) {
                if (item.id === winner.id) continue;
                await new Promise((resolve, reject) => {
                    this.db.run(
                        `UPDATE ${table} SET category = ? WHERE LOWER(TRIM(category)) = LOWER(TRIM(?))`,
                        [canonical, item.name],
                        (err) => (err ? reject(err) : resolve())
                    );
                });
                await new Promise((resolve, reject) => {
                    this.db.run('DELETE FROM finance_categories WHERE id = ?', [item.id], (err) =>
                        err ? reject(err) : resolve()
                    );
                });
            }
        }

        try {
            fs.writeFileSync(flagPath, new Date().toISOString(), 'utf8');
        } catch (_) {}
    }

    _incomeCategoryForRemittanceReceipt(receipt) {
        return this._isAutoOfficeTransferReceipt(receipt) ? 'Kantor' : 'Kolektor';
    }

    _parseIncomeDateFromTimestamp(ts) {
        if (!ts) return new Date().toISOString().split('T')[0];
        const s = String(ts).trim();
        if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
        const d = new Date(s);
        if (!Number.isNaN(d.getTime())) return d.toISOString().split('T')[0];
        return new Date().toISOString().split('T')[0];
    }

    _mapRemittancePaymentMethodLabel(method) {
        const m = String(method || '').trim().toLowerCase();
        if (!m) return '';
        if (m === 'cash' || m === 'tunai') return 'Cash';
        if (m.includes('transfer')) return 'Transfer Bank';
        if (m === 'ewallet' || m.includes('wallet')) return 'E-Wallet';
        return String(method || '').trim();
    }

    _buildIncomeFromRemittanceReceipt(receipt) {
        const category = this._incomeCategoryForRemittanceReceipt(receipt);
        const collectorName = receipt.collector_name || `Kolektor #${receipt.collector_id}`;
        const amount = Number(receipt.amount != null ? receipt.amount : receipt.amount_net) || 0;
        const notes = String(receipt.notes || '').trim();
        let description;
        if (category === 'Kantor') {
            description = notes || `Pembayaran transfer kantor — ${collectorName}`;
        } else {
            description = `Setoran kolektor — ${collectorName}`;
        }
        return {
            description,
            amount,
            category,
            income_date: this._parseIncomeDateFromTimestamp(receipt.received_at),
            payment_method: this._mapRemittancePaymentMethodLabel(receipt.payment_method),
            notes: notes || `Riwayat setoran #${receipt.id}`,
            source_type: 'collector_remittance',
            source_id: receipt.id
        };
    }

    /** Sinkronkan satu baris pemasukan dari riwayat setoran / penerimaan kantor. */
    async syncIncomeFromRemittanceReceipt(receiptOrId) {
        await this._ensureIncomeSourceColumns();
        await this.ensureCollectorKantorIncomeCategories();

        let receipt = receiptOrId;
        if (
            typeof receiptOrId === 'number' ||
            (typeof receiptOrId === 'string' && /^\d+$/.test(String(receiptOrId)))
        ) {
            receipt = await this.getCollectorRemittanceReceiptById(receiptOrId);
        }
        if (!receipt || !receipt.id) return null;

        const data = this._buildIncomeFromRemittanceReceipt(receipt);
        const tenantIdForRow = this._resolveTenantIdForInsert(
            receipt.tenant_id != null ? receipt.tenant_id : null
        );
        const existing = await new Promise((resolve, reject) => {
            this.db.get(
                `SELECT id FROM income WHERE source_type = 'collector_remittance' AND source_id = ?`,
                [receipt.id],
                (err, row) => (err ? reject(err) : resolve(row))
            );
        });

        if (existing?.id) {
            return new Promise((resolve, reject) => {
                this.db.run(
                    `UPDATE income SET description = ?, amount = ?, category = ?, income_date = ?,
                        payment_method = ?, notes = ?, tenant_id = ?, updated_at = datetime('now','localtime')
                     WHERE id = ?`,
                    [
                        data.description,
                        data.amount,
                        data.category,
                        data.income_date,
                        data.payment_method,
                        data.notes,
                        tenantIdForRow,
                        existing.id
                    ],
                    function (err) {
                        if (err) reject(err);
                        else resolve({ id: existing.id, ...data, tenant_id: tenantIdForRow, updated: true });
                    }
                );
            });
        }

        return new Promise((resolve, reject) => {
            this.db.run(
                `INSERT INTO income (description, amount, category, income_date, payment_method, notes, source_type, source_id, tenant_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    data.description,
                    data.amount,
                    data.category,
                    data.income_date,
                    data.payment_method,
                    data.notes,
                    data.source_type,
                    data.source_id,
                    tenantIdForRow
                ],
                function (err) {
                    if (err) reject(err);
                    else resolve({ id: this.lastID, ...data, tenant_id: tenantIdForRow, created: true });
                }
            );
        });
    }

    async deleteIncomeByRemittanceReceiptId(receiptId, dbRun = null) {
        await this._ensureIncomeSourceColumns();
        const id = parseInt(String(receiptId), 10);
        if (!Number.isFinite(id) || id <= 0) return { deleted: 0 };
        const run =
            dbRun ||
            ((sql, params) =>
                new Promise((resolve, reject) => {
                    this.db.run(sql, params, function (err) {
                        if (err) reject(err);
                        else resolve({ changes: this.changes });
                    });
                }));
        return run(`DELETE FROM income WHERE source_type = 'collector_remittance' AND source_id = ?`, [id]);
    }

    /** Backfill sekali: riwayat setoran lama → manajemen pemasukan. */
    async backfillIncomeFromRemittanceReceipts() {
        const flagPath = path.join(path.dirname(this.dbPath), '.income_remittance_backfill_v1');
        if (fs.existsSync(flagPath)) return { skipped: true };

        await this._ensureIncomeSourceColumns();
        await this.ensureCollectorRemittanceReceiptsTable();
        await this.ensureCollectorKantorIncomeCategories();

        const rows = await new Promise((resolve, reject) => {
            this.db.all('SELECT id FROM collector_remittance_receipts ORDER BY id ASC', [], (err, r) =>
                err ? reject(err) : resolve(r || [])
            );
        });

        let synced = 0;
        for (const row of rows) {
            try {
                await this.syncIncomeFromRemittanceReceipt(row.id);
                synced++;
            } catch (e) {
                console.error(`[billing] backfill income remittance #${row.id}:`, e.message);
            }
        }

        try {
            fs.writeFileSync(flagPath, new Date().toISOString(), 'utf8');
        } catch (_) {}
        return { synced };
    }

    // Method untuk mengelola income (pemasukan)
    async addIncome(incomeData) {
        const tenantIdForRow = this._resolveTenantIdForInsert(incomeData && incomeData.tenant_id);
        return new Promise((resolve, reject) => {
            const { description, amount, category, income_date, payment_method, notes } = incomeData;
            
            const sql = `INSERT INTO income (description, amount, category, income_date, payment_method, notes, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?)`;
            
            this.db.run(sql, [description, amount, category, income_date, payment_method, notes, tenantIdForRow], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id: this.lastID, tenant_id: tenantIdForRow, ...incomeData });
                }
            });
        });
    }

    async getIncomes(startDate = null, endDate = null, options = {}) {
        setImmediate(() => {
            this.backfillIncomeFromRemittanceReceipts().catch(() => {});
        });
        await this._ensureIncomeSourceColumns();
        const { getTenantId, hasTenantContext } = require('./platform/tenantContext');
        const tenantId = options.tenantId != null
            ? options.tenantId
            : (hasTenantContext() ? getTenantId() : null);
        return new Promise((resolve, reject) => {
            let sql = 'SELECT * FROM income';
            const params = [];
            const conds = [];
            if (tenantId != null) { conds.push('tenant_id = ?'); params.push(tenantId); }
            if (startDate && endDate) { conds.push('income_date BETWEEN ? AND ?'); params.push(startDate, endDate); }
            if (conds.length) sql += ' WHERE ' + conds.join(' AND ');
            
            sql += ' ORDER BY income_date DESC';
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async updateIncome(id, incomeData) {
        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            const { description, amount, category, income_date, payment_method, notes } = incomeData;
            
            const sql = `UPDATE income SET description = ?, amount = ?, category = ?, income_date = ?, payment_method = ?, notes = ?, updated_at = datetime('now','localtime') WHERE id = ?${_t.sql}`;
            
            this.db.run(sql, [description, amount, category, income_date, payment_method, notes, id, ..._t.params], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, ...incomeData });
                }
            });
        });
    }

    async deleteIncome(id) {
        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            const sql = `DELETE FROM income WHERE id = ?${_t.sql}`;
            
            this.db.run(sql, [id, ..._t.params], function(err) {
                if (err) {
                    reject(err);
                } else {
                    resolve({ id, deleted: true });
                }
            });
        });
    }

    /** Migrasi sekali: komisi kolektor dari kategori legacy ke BAYAR KERJASAMA. */
    async _migrateCollectorCommissionExpenseCategory() {
        const flagPath = path.join(
            path.dirname(this.dbPath),
            '.collector_commission_expense_category_bayar_kerjasama_v1'
        );
        if (fs.existsSync(flagPath)) return;
        await new Promise((resolve, reject) => {
            this.db.run(
                `UPDATE expenses
                 SET category = ?
                 WHERE description LIKE ?
                   AND TRIM(COALESCE(category, '')) != ?`,
                [
                    COLLECTOR_COMMISSION_EXPENSE_CATEGORY,
                    COLLECTOR_COMMISSION_EXPENSE_DESC_PREFIX,
                    COLLECTOR_COMMISSION_EXPENSE_CATEGORY
                ],
                function (err) {
                    if (err) reject(err);
                    else resolve(this.changes || 0);
                }
            );
        });
        try {
            fs.writeFileSync(flagPath, new Date().toISOString(), 'utf8');
        } catch (_) {}
    }

    // Method untuk mendapatkan statistik komisi kolektor
    async getCommissionStats(startDate = null, endDate = null) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT 
                    c.id as collector_id,
                    c.name as collector_name,
                    COUNT(p.id) as payment_count,
                    SUM(p.amount) as total_collected,
                    SUM(p.commission_amount) as total_commission,
                    AVG(p.commission_amount) as avg_commission,
                    MAX(p.payment_date) as last_payment_date
                FROM collectors c
                LEFT JOIN payments p ON c.id = p.collector_id AND p.payment_type = 'collector'
            `;
            
            const params = [];
            if (startDate && endDate) {
                sql += ' WHERE DATE(p.payment_date) BETWEEN ? AND ?';
                params.push(startDate, endDate);
            }
            
            sql += ' GROUP BY c.id, c.name ORDER BY total_commission DESC';
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    // Hitung total komisi dari expenses
                    let expenseSql = `
                        SELECT SUM(amount) as total_commission_expenses
                        FROM expenses 
                        WHERE description LIKE ?
                    `;
                    const expenseParams = [COLLECTOR_COMMISSION_EXPENSE_DESC_PREFIX];
                    
                    if (startDate && endDate) {
                        expenseSql += ' AND DATE(expense_date) BETWEEN ? AND ?';
                        expenseParams.push(startDate, endDate);
                    }
                    
                    this.db.get(expenseSql, expenseParams, (err, expenseRow) => {
                        if (err) {
                            reject(err);
                        } else {
                            resolve({
                                collectors: rows,
                                totalCommissionExpenses: expenseRow ? expenseRow.total_commission_expenses || 0 : 0,
                                totalCommissionFromPayments: rows.reduce((sum, row) => sum + (row.total_commission || 0), 0)
                            });
                        }
                    });
                }
            });
        });
    }

    // Method untuk mendapatkan kolektor dengan pending amounts dan statistik (untuk remittance)
    async getCollectorsWithPendingAmounts(month = null, year = null, options = {}) {
        await this._ensureRemittanceNetAppliedColumn();
        // Tenant eksplisit lebih andal daripada ALS (bisa hilang di callback / Promise.all mobile).
        const tenantId =
            options.tenantId != null && Number.isFinite(Number(options.tenantId))
                ? Number(options.tenantId)
                : hasTenantContext()
                  ? Number(getTenantId())
                  : null;
        const tLit = Number.isFinite(tenantId) && tenantId > 0 ? tenantId : null;
        const collectors = await new Promise((resolve, reject) => {
            const params = [];
            let sql = `SELECT id, name, phone, commission_rate FROM collectors WHERE status = 'active'`;
            if (tLit) {
                sql += ' AND tenant_id = ?';
                params.push(tLit);
            }
            sql += ' ORDER BY name';
            this.db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
        });
        let dateWhere = '';
        const payParams = [];
        if (month && String(month) === 'all' && year) {
            dateWhere = ` AND strftime('%Y', p.payment_date) = ?`;
            payParams.push(String(year));
        } else if (month && year) {
            dateWhere = ` AND strftime('%m', p.payment_date) = ? AND strftime('%Y', p.payment_date) = ?`;
            payParams.push(String(month).padStart(2, '0'), String(year));
        }
        // Filter tenant lewat invoice (sumber kebenaran). payments.tenant_id bisa salah bila insert tanpa ALS.
        if (tLit) {
            dateWhere += ' AND i.tenant_id = ?';
            payParams.push(tLit);
        }
        const payments = await new Promise((resolve, reject) => {
            this.db.all(
                `SELECT p.collector_id, p.amount, p.commission_amount, p.discount_amount, p.notes,
                        p.payment_method,
                        COALESCE(p.remittance_net_applied, 0) as remittance_net_applied, p.remittance_status, p.payment_date,
                        COALESCE(i.amount, 0) as invoice_amount,
                        i.created_at as invoice_created_at
                 FROM payments p
                 INNER JOIN invoices i ON i.id = p.invoice_id
                 WHERE p.payment_type = 'collector' ${dateWhere}`,
                payParams,
                (err, rows) => (err ? reject(err) : resolve(rows || []))
            );
        });

        // Sudah setor = jumlah riwayat terima setoran kasir (bukan remittance_net_applied).
        // Transfer pelanggan ke kantor (auto) dikecualikan — bukan setoran tunai kolektor.
        let receiptDateWhere = '';
        const receiptParams = [];
        if (month && String(month) === 'all' && year) {
            receiptDateWhere = ` AND strftime('%Y', COALESCE(r.received_at, r.created_at)) = ?`;
            receiptParams.push(String(year));
        } else if (month && year) {
            receiptDateWhere =
                ` AND strftime('%m', COALESCE(r.received_at, r.created_at)) = ?` +
                ` AND strftime('%Y', COALESCE(r.received_at, r.created_at)) = ?`;
            receiptParams.push(String(month).padStart(2, '0'), String(year));
        }
        if (tLit) {
            receiptDateWhere += ' AND COALESCE(r.tenant_id, c.tenant_id) = ?';
            receiptParams.push(tLit);
        }
        const receiptRows = await new Promise((resolve, reject) => {
            this.db.all(
                `SELECT r.collector_id, COALESCE(SUM(r.amount_net), 0) AS sudah_setor
                 FROM collector_remittance_receipts r
                 LEFT JOIN collectors c ON c.id = r.collector_id
                 WHERE r.payment_id IS NULL
                   AND LOWER(COALESCE(r.notes, '')) NOT LIKE '%transfer langsung ke rekening kantor%'
                   ${receiptDateWhere}
                 GROUP BY r.collector_id`,
                receiptParams,
                (err, rows) => (err ? reject(err) : resolve(rows || []))
            );
        });
        const receiptSudahSetor = {};
        for (const row of receiptRows) {
            receiptSudahSetor[row.collector_id] = Number(row.sudah_setor) || 0;
        }

        const useMonthPeriod = Boolean(month && year && String(month) !== 'all');
        const useYearPeriod = Boolean(month && String(month) === 'all' && year);
        const periodMonth = useMonthPeriod ? String(month).padStart(2, '0') : null;
        const periodYear = year != null ? String(year) : null;

        const isInvoiceInSelectedPeriod = (invoiceCreatedAt) => {
            if (!useMonthPeriod && !useYearPeriod) return true;
            const raw = String(invoiceCreatedAt || '');
            const y = raw.length >= 4 ? raw.slice(0, 4) : '';
            const m = raw.length >= 7 ? raw.slice(5, 7) : '';
            if (useYearPeriod) return y === periodYear;
            return y === periodYear && m === periodMonth;
        };

        const emptySums = () => ({
            total_lunas_gross: 0,
            total_lunas_transfer: 0,
            total_commission_cash: 0,
            sudah_setor: 0,
            pending_amount: 0,
            pending_payments_count: 0,
            total_diterima_kolektor: 0,
            diterima_tagihan_periode: 0,
            diterima_tunggakan: 0,
            total_discount: 0,
            discount_tagihan_periode: 0,
            discount_tunggakan: 0,
            count_diterima_tagihan_periode: 0,
            count_diterima_tunggakan: 0
        });

        const sums = {};
        for (const c of collectors) {
            sums[c.id] = {
                ...emptySums(),
                sudah_setor: receiptSudahSetor[c.id] || 0
            };
        }
        for (const p of payments) {
            const cid = p.collector_id;
            if (!sums[cid]) continue;
            const disc = effectivePaymentDiscount(p);
            const jumlah = paymentJumlahSetelahDiskon({ ...p, discount_amount: disc });
            const isTransfer = isCollectorTransferPaymentMethod(p.payment_method);
            const inPeriod = isInvoiceInSelectedPeriod(p.invoice_created_at);

            sums[cid].total_discount += disc;
            sums[cid].total_diterima_kolektor += jumlah;
            if (inPeriod) {
                sums[cid].diterima_tagihan_periode += jumlah;
                sums[cid].discount_tagihan_periode += disc;
                sums[cid].count_diterima_tagihan_periode += 1;
            } else {
                sums[cid].diterima_tunggakan += jumlah;
                sums[cid].discount_tunggakan += disc;
                sums[cid].count_diterima_tunggakan += 1;
            }

            if (isTransfer) {
                sums[cid].total_lunas_transfer += jumlah;
                continue;
            }

            sums[cid].total_lunas_gross += jumlah;
            sums[cid].total_commission_cash += Number(p.commission_amount) || 0;
            const pool = paymentRemittancePoolRp({ ...p, discount_amount: disc });
            const applied = Number(p.remittance_net_applied) || 0;
            const remain = pool - applied;
            if (paymentEligibleForCollectorRemittance(p) && remain > 0.009) {
                sums[cid].pending_payments_count += 1;
            }
        }
        for (const cid of Object.keys(sums)) {
            const s = sums[cid];
            // BELUM SETOR = Lunas Kolektor (tunai) − Sudah setor (riwayat kasir)
            s.pending_amount = Math.max(0, Math.round((s.total_lunas_gross - s.sudah_setor) * 100) / 100);
            s.total_discount = Math.round(s.total_discount * 100) / 100;
            s.discount_tagihan_periode = Math.round(s.discount_tagihan_periode * 100) / 100;
            s.discount_tunggakan = Math.round(s.discount_tunggakan * 100) / 100;
            s.total_diterima_kolektor = Math.round(s.total_diterima_kolektor * 100) / 100;
            s.diterima_tagihan_periode = Math.round(s.diterima_tagihan_periode * 100) / 100;
            s.diterima_tunggakan = Math.round(s.diterima_tunggakan * 100) / 100;
        }
        return collectors.map((c) => ({
            ...c,
            ...(sums[c.id] || emptySums())
        }));
    }

    /**
     * Statistik area kolektor (sama logika kartu / kartu kolektor di halaman Laporan Kolektor admin).
     * month/year kosong atau 'all' = tanpa filter tanggal (seluruh riwayat).
     */
    async getCollectorReportsAreaRowsAndSummary(month, year, collectorId = null, options = {}) {
        const m =
            month != null && String(month).trim() !== '' && String(month) !== 'all'
                ? parseInt(String(month), 10)
                : NaN;
        const y =
            year != null && String(year).trim() !== '' && String(year) !== 'all'
                ? parseInt(String(year), 10)
                : NaN;
        const useMonthRange = Number.isFinite(m) && m >= 1 && m <= 12 && Number.isFinite(y);
        const useYearRange = String(month) === 'all' && Number.isFinite(y);
        const useRange = useMonthRange || useYearRange;
        const hasAreas = await this._hasAreasReferenceTable();
        const areaMatch = this._sqlCustomerMatchesCollectorAreaRow(hasAreas, 'ca', 'cust');
        const joinCollectorArea = `JOIN collector_areas ca ON ca.collector_id = c.id AND ${areaMatch}`;
        let invDate = '1=1';
        let cpExtra = '';
        let cpCntExtra = '';
        if (useRange) {
            const startDate = useYearRange ? `${y}-01-01` : `${y}-${String(m).padStart(2, '0')}-01`;
            const endDate = useYearRange ? `${y}-12-31` : new Date(y, m, 0).toISOString().split('T')[0];
            invDate = `DATE(i.created_at) >= '${startDate}' AND DATE(i.created_at) <= '${endDate}'`;
            cpExtra = `AND cp.collected_at >= '${startDate}' AND cp.collected_at <= '${endDate} 23:59:59'`;
            cpCntExtra = `AND cp2.collected_at >= '${startDate}' AND cp2.collected_at <= '${endDate} 23:59:59'`;
        }
        const colFilter =
            collectorId != null && Number.isFinite(parseInt(String(collectorId), 10))
                ? `AND c.id = ${parseInt(String(collectorId), 10)}`
                : '';
        const tenantId =
            options.tenantId != null && Number.isFinite(Number(options.tenantId))
                ? Number(options.tenantId)
                : hasTenantContext()
                  ? Number(getTenantId())
                  : null;
        const tLit = Number.isFinite(tenantId) && tenantId > 0 ? tenantId : null;
        const custTenant = tLit ? ` AND cust.tenant_id = ${tLit}` : '';
        const colTenant = tLit ? ` AND c.tenant_id = ${tLit}` : '';
        const invSubFrom = `
                           FROM invoices i
                           JOIN customers cust ON i.customer_id = cust.id
                           ${joinCollectorArea}`;
        const sql = `
                SELECT c.*,
                       (
                           SELECT COALESCE(SUM(i.amount), 0)
                           ${invSubFrom}
                           WHERE (${invDate})${custTenant}
                       ) as total_tagihan_area,
                       (
                           SELECT COUNT(i.id)
                           ${invSubFrom}
                           WHERE (${invDate})${custTenant}
                       ) as count_tagihan_area,
                       (
                           SELECT COALESCE(SUM(i.amount), 0)
                           ${invSubFrom}
                           WHERE i.status = 'paid' AND (${invDate})${custTenant}
                       ) as total_lunas_area,
                       (
                           SELECT COUNT(i.id)
                           ${invSubFrom}
                           WHERE i.status = 'paid' AND (${invDate})${custTenant}
                       ) as count_lunas_area,
                       (
                           SELECT COALESCE(SUM(i.amount), 0)
                           ${invSubFrom}
                           WHERE i.status = 'unpaid' AND (${invDate})${custTenant}
                       ) as total_belum_lunas_amount,
                       (
                           SELECT COUNT(i.id)
                           ${invSubFrom}
                           WHERE i.status = 'unpaid' AND (${invDate})${custTenant}
                       ) as total_belum_lunas_count,
                       (
                           SELECT COUNT(*)
                           FROM collector_payments cp2
                           WHERE cp2.collector_id = c.id
                             AND cp2.status = 'completed'
                             ${useRange ? cpCntExtra : ''}
                       ) as total_payments,
                       COALESCE(SUM(cp.payment_amount), 0) as total_payment_amount,
                       COALESCE(SUM(cp.commission_amount), 0) as total_commission
                FROM collectors c
                LEFT JOIN collector_payments cp ON c.id = cp.collector_id
                    AND cp.status = 'completed'
                    ${useRange ? cpExtra : ''}
                WHERE c.status = 'active' ${colFilter}${colTenant}
                GROUP BY c.id
                ORDER BY c.name
            `;
        const list = await new Promise((resolve, reject) => {
            this.db.all(sql, [], (err, rows) => (err ? reject(err) : resolve(rows || [])));
        });
        let summary = {
            total_tagihan: 0,
            total_lunas: 0,
            total_belum_lunas: 0,
            total_komisi: 0
        };
        list.forEach((c) => {
            summary.total_komisi += Number(c.total_commission) || 0;
        });
        if (useMonthRange) {
            const canon = await this.getMonthlyTagihanTotals(m, y, { scope: 'collector_territory' });
            const global = await this.getMonthlyTagihanTotals(m, y, { scope: 'all' });
            summary = {
                total_tagihan: canon.total_tagihan,
                total_lunas: canon.total_lunas,
                total_belum_lunas: canon.total_belum_lunas,
                total_komisi: summary.total_komisi,
                total_tagihan_global: global.total_tagihan,
                total_tagihan_outside_collector_pool: Math.max(
                    0,
                    global.total_tagihan - canon.total_tagihan
                )
            };
        } else {
            list.forEach((c) => {
                summary.total_tagihan += Number(c.total_tagihan_area) || 0;
                summary.total_lunas += Number(c.total_lunas_area) || 0;
                summary.total_belum_lunas += Number(c.total_belum_lunas_amount) || 0;
            });
        }
        return { rows: list, summary };
    }

    // Method untuk mendapatkan riwayat komisi (expenses) — bukan log setoran kasir (lihat getCollectorRemittanceReceipts).
    async getCommissionExpenses() {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    e.id,
                    e.description,
                    e.amount,
                    e.expense_date as received_at,
                    e.payment_method,
                    e.notes,
                    SUBSTR(e.description, 18) as collector_name
                FROM expenses e
                WHERE e.description LIKE ?
                ORDER BY e.expense_date DESC
                LIMIT 20
            `;
            
            this.db.all(sql, [COLLECTOR_COMMISSION_EXPENSE_DESC_PREFIX], (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }

    /** Tabel log penerimaan setoran ke kasir (Terima Setoran admin). */
    async ensureCollectorRemittanceReceiptsTable() {
        return new Promise((resolve, reject) => {
            const sql = `CREATE TABLE IF NOT EXISTS collector_remittance_receipts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                collector_id INTEGER NOT NULL,
                amount_net REAL NOT NULL,
                payment_method TEXT,
                notes TEXT,
                received_at TEXT NOT NULL,
                created_at TEXT DEFAULT (datetime('now','localtime')),
                updated_at TEXT,
                FOREIGN KEY (collector_id) REFERENCES collectors(id)
            )`;
            this.db.run(sql, (err) => {
                if (err) return reject(err);
                this.db.run(
                    'ALTER TABLE collector_remittance_receipts ADD COLUMN updated_at TEXT',
                    () => {}
                );
                this.db.run(
                    'CREATE INDEX IF NOT EXISTS idx_crr_collector ON collector_remittance_receipts(collector_id)',
                    () => {}
                );
                this.db.run(
                    'CREATE INDEX IF NOT EXISTS idx_crr_received ON collector_remittance_receipts(received_at)',
                    () => {}
                );
                // Satu kali: hapus entri expenses "Komisi Kolektor … Citra Dewi" yang dulu salah dipakai sebagai riwayat setoran di UI.
                const flagPath = path.join(path.dirname(this.dbPath), '.legacy_remittance_ui_cleanup_citra_dewi');
                if (!fs.existsSync(flagPath)) {
                    this.db.run(
                        `DELETE FROM expenses
                         WHERE category = 'Operasional'
                           AND description LIKE 'Komisi Kolektor%'
                           AND LOWER(description) LIKE '%citra%dewi%'`,
                        (delErr) => {
                            if (delErr) {
                                console.error('[billing] Cleanup legacy remittance UI (Citra Dewi):', delErr.message);
                            }
                            try {
                                fs.writeFileSync(flagPath, new Date().toISOString(), 'utf8');
                            } catch (wErr) {
                                console.warn('[billing] Could not write cleanup flag:', wErr.message);
                            }
                            resolve();
                        }
                    );
                } else {
                    resolve();
                }
            });
        });
    }

    /** Filter tanggal + kolektor untuk riwayat setoran (UI & export). */
    _buildRemittanceReceiptDateWhere(month, year, collectorId, alias = 'r') {
        const m =
            month != null && String(month).trim() !== '' && String(month) !== 'all'
                ? parseInt(String(month), 10)
                : NaN;
        const y =
            year != null && String(year).trim() !== '' && String(year) !== 'all'
                ? parseInt(String(year), 10)
                : NaN;
        const useRange = Number.isFinite(m) && m >= 1 && m <= 12 && Number.isFinite(y);
        let where = '';
        const params = [];
        if (useRange) {
            const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
            const endDate = new Date(y, m, 0).toISOString().split('T')[0];
            where +=
                ' WHERE date(COALESCE(' +
                alias +
                '.received_at, ' +
                alias +
                '.created_at)) >= date(?) AND date(COALESCE(' +
                alias +
                '.received_at, ' +
                alias +
                '.created_at)) <= date(?)';
            params.push(startDate, endDate);
        }
        const cid = parseInt(String(collectorId), 10);
        if (Number.isFinite(cid) && cid > 0) {
            where += where ? ' AND ' : ' WHERE ';
            where += alias + '.collector_id = ?';
            params.push(cid);
        }
        const _tC = this._tenantWhere('c');
        if (_tC.sql) {
            where += where ? ' AND ' : ' WHERE ';
            where += 'c.tenant_id = ?';
            params.push(_tC.params[0]);
        }
        return { where, params, useRange, month: m, year: y };
    }

    /** Riwayat penerimaan setoran (nilai net yang disetor ke kasir). */
    async getCollectorRemittanceReceipts(opts = 80) {
        await this.ensureCollectorRemittanceReceiptsTable();
        try {
            await this.purgeOrphanAutoOfficeTransferRemittanceReceipts();
        } catch (purgeErr) {
            try {
                logger.warn('[billing] purge orphan office transfer remittance:', purgeErr.message);
            } catch (_) {}
        }
        const conf =
            typeof opts === 'number' || typeof opts === 'string'
                ? { limit: opts }
                : opts && typeof opts === 'object'
                  ? opts
                  : {};
        const lim = Math.min(20000, Math.max(1, parseInt(String(conf.limit), 10) || 5000));
        const { where, params } = this._buildRemittanceReceiptDateWhere(
            conf.month,
            conf.year,
            conf.collector_id,
            'r'
        );
        const joinWhere = where ? where.replace(/^ WHERE /, ' AND ') : '';
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    r.id,
                    r.collector_id,
                    r.amount_net as amount,
                    r.payment_method,
                    r.notes,
                    r.received_at,
                    r.updated_at,
                    c.name as collector_name
                FROM collector_remittance_receipts r
                JOIN collectors c ON c.id = r.collector_id
                WHERE 1=1${joinWhere}
                ORDER BY datetime(COALESCE(r.received_at, r.created_at)) DESC, r.id DESC
                LIMIT ?
            `;
            params.push(lim);
            this.db.all(sql, params, (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });
    }

    async getCollectorRemittanceReceiptById(receiptId) {
        await this.ensureCollectorRemittanceReceiptsTable();
        await this._ensureRemittanceReceiptPaymentIdColumn();
        const id = parseInt(String(receiptId), 10);
        if (!Number.isFinite(id) || id <= 0) return null;
        return new Promise((resolve, reject) => {
            const _tC = this._tenantWhere('c');
            this.db.get(
                `SELECT r.id, r.collector_id, r.amount_net as amount, r.payment_method, r.notes,
                        r.received_at, r.created_at, r.updated_at, r.payment_id,
                        c.name as collector_name
                 FROM collector_remittance_receipts r
                 JOIN collectors c ON c.id = r.collector_id
                 WHERE r.id = ?${_tC.sql}`,
                [id, ..._tC.params],
                (err, row) => (err ? reject(err) : resolve(row || null))
            );
        });
    }

    _isAutoOfficeTransferReceipt(row) {
        const notes = String(row?.notes || '').toLowerCase();
        const method = String(row?.payment_method || '').toLowerCase();
        return (
            notes.includes('transfer langsung ke rekening kantor') ||
            (isCollectorTransferPaymentMethod(method) && notes.includes('transfer'))
        );
    }

    async _ensureRemittanceReceiptPaymentIdColumn() {
        if (this._remittanceReceiptPaymentIdEnsured) return;
        await this.ensureCollectorRemittanceReceiptsTable();
        await new Promise((resolve) => {
            this.db.run('ALTER TABLE collector_remittance_receipts ADD COLUMN payment_id INTEGER', (err) => {
                if (err && !String(err.message || '').toLowerCase().includes('duplicate')) {
                    try {
                        logger.warn('[billing] collector_remittance_receipts.payment_id:', err.message);
                    } catch (_) {}
                }
                this._remittanceReceiptPaymentIdEnsured = true;
                resolve();
            });
        });
        await new Promise((resolve) => {
            this.db.run(
                'CREATE INDEX IF NOT EXISTS idx_crr_payment ON collector_remittance_receipts(payment_id)',
                () => resolve()
            );
        });
    }

    /**
     * Hapus riwayat setoran kantor otomatis (transfer langsung) saat pembayaran dibatalkan.
     */
    async _deleteAutoOfficeTransferRemittanceForPayment(payment, dbGet, dbRun) {
        if (!payment?.collector_id || !isCollectorTransferPaymentMethod(payment.payment_method)) {
            return { deleted: 0 };
        }
        if (String(payment.remittance_status || '') !== 'remitted') {
            return { deleted: 0 };
        }

        await this._ensureRemittanceReceiptPaymentIdColumn();
        await this._ensureIncomeSourceColumns();

        const linkedReceipts = await new Promise((resolve, reject) => {
            this.db.all(
                'SELECT id FROM collector_remittance_receipts WHERE payment_id = ?',
                [payment.id],
                (err, rows) => (err ? reject(err) : resolve(rows || []))
            );
        });
        for (const row of linkedReceipts) {
            await this.deleteIncomeByRemittanceReceiptId(row.id, dbRun);
        }

        const byPaymentId = await dbRun(
            'DELETE FROM collector_remittance_receipts WHERE payment_id = ?',
            [payment.id]
        );
        if (byPaymentId.changes > 0) {
            return { deleted: byPaymentId.changes };
        }

        const notes = String(payment.remittance_notes || '').trim();
        if (!notes || !this._isAutoOfficeTransferReceipt({ notes, payment_method: 'transfer' })) {
            return { deleted: 0 };
        }

        const legacy = await dbGet(
            `SELECT id FROM collector_remittance_receipts
             WHERE collector_id = ? AND payment_method = 'transfer' AND notes = ?
             ORDER BY id DESC LIMIT 1`,
            [payment.collector_id, notes]
        );
        if (!legacy?.id) {
            return { deleted: 0 };
        }
        await this.deleteIncomeByRemittanceReceiptId(legacy.id, dbRun);
        const del = await dbRun('DELETE FROM collector_remittance_receipts WHERE id = ?', [legacy.id]);
        return { deleted: del.changes || 0, receipt_id: legacy.id };
    }

    /**
     * Bersihkan riwayat transfer kantor yang pembayarannya sudah tidak ada (mis. sudah dibatalkan sebelum perbaikan ini).
     */
    async purgeOrphanAutoOfficeTransferRemittanceReceipts() {
        await this.ensureCollectorRemittanceReceiptsTable();
        await this._ensureRemittanceReceiptPaymentIdColumn();
        return new Promise((resolve, reject) => {
            this.db.run(
                `DELETE FROM collector_remittance_receipts
                 WHERE payment_method = 'transfer'
                   AND LOWER(COALESCE(notes, '')) LIKE '%transfer langsung ke rekening kantor%'
                   AND (
                     (payment_id IS NOT NULL AND NOT EXISTS (
                       SELECT 1 FROM payments p WHERE p.id = collector_remittance_receipts.payment_id
                     ))
                     OR (
                       payment_id IS NULL
                       AND NOT EXISTS (
                         SELECT 1 FROM payments p
                         WHERE IFNULL(p.payment_type, 'collector') = 'collector'
                           AND p.collector_id = collector_remittance_receipts.collector_id
                           AND TRIM(COALESCE(p.remittance_notes, '')) = TRIM(COALESCE(collector_remittance_receipts.notes, ''))
                       )
                     )
                   )`,
                function (err) {
                    if (err) reject(err);
                    else resolve({ deleted: this.changes || 0 });
                }
            );
        });
    }

    /** Batalkan alokasi setoran tunai kolektor (LIFO) — dipakai saat koreksi riwayat. */
    async _rollbackCollectorRemittanceNet(collectorId, amountRp) {
        const collectorIdNum = parseInt(String(collectorId), 10);
        const targetCents = Math.round(Number(amountRp) * 100);
        if (!Number.isFinite(collectorIdNum) || collectorIdNum <= 0 || targetCents <= 0) return;

        await this._ensureRemittanceNetAppliedColumn();
        const dbRun = (sql, params = []) =>
            new Promise((resolve, reject) => {
                this.db.run(sql, params, function (err) {
                    if (err) reject(err);
                    else resolve({ changes: this.changes });
                });
            });
        const dbAll = (sql, params = []) =>
            new Promise((resolve, reject) => {
                this.db.all(sql, params, (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            });

        const rows = await dbAll(
            `SELECT p.id, p.amount, p.commission_amount, p.discount_amount, p.notes, p.payment_method,
                    COALESCE(p.remittance_net_applied, 0) as remittance_net_applied,
                    COALESCE(i.amount, 0) as invoice_amount
             FROM payments p
             INNER JOIN invoices i ON i.id = p.invoice_id
             WHERE p.collector_id = ?
               AND p.payment_type = 'collector'
               AND COALESCE(p.remittance_net_applied, 0) > 0.009
               AND NOT ${sqlPaymentMethodIsTransfer('p')}
             ORDER BY datetime(COALESCE(p.remittance_date, p.payment_date, '1970-01-01')) DESC, p.id DESC`,
            [collectorIdNum]
        );

        let remaining = targetCents;
        for (const row of rows) {
            if (remaining <= 0) break;
            const appliedCents = Math.round((Number(row.remittance_net_applied) || 0) * 100);
            if (appliedCents <= 0) continue;
            const poolCents = Math.round(paymentRemittancePoolRp(row) * 100);

            if (remaining >= appliedCents) {
                await dbRun(
                    `UPDATE payments SET
                        remittance_net_applied = 0,
                        remittance_status = NULL,
                        remittance_date = NULL,
                        remittance_notes = NULL
                     WHERE id = ?`,
                    [row.id]
                );
                remaining -= appliedCents;
            } else {
                const newAppliedCents = appliedCents - remaining;
                const newAppliedRp = newAppliedCents / 100;
                const fullyRemitted = newAppliedCents >= poolCents - 1;
                await dbRun(
                    `UPDATE payments SET
                        remittance_net_applied = ?,
                        remittance_status = ?,
                        remittance_date = CASE WHEN ? THEN remittance_date ELSE NULL END
                     WHERE id = ?`,
                    [newAppliedRp, fullyRemitted ? 'remitted' : 'pending', fullyRemitted, row.id]
                );
                remaining = 0;
            }
        }
        if (remaining > 1) {
            throw new Error(
                'Koreksi setoran gagal: alokasi pembayaran kolektor tidak cukup untuk mengembalikan jumlah lama'
            );
        }
    }

    /** Alokasi setoran tunai ke baris payments (tanpa insert log riwayat). */
    async _applyCollectorRemittanceAllocation(collectorId, amountRp, remitDate, noteStr) {
        const collectorIdNum = parseInt(String(collectorId), 10);
        const targetNet = Number(amountRp);
        const targetCents = Math.round(targetNet * 100);
        if (!Number.isFinite(collectorIdNum) || collectorIdNum <= 0) {
            throw new Error('ID kolektor tidak valid');
        }
        if (!Number.isFinite(targetNet) || targetNet <= 0) return { updatedPayments: 0 };

        await this._ensurePaymentsDiscountColumn();
        await this._ensureRemittanceNetAppliedColumn();

        const dbRun = (sql, params = []) =>
            new Promise((resolve, reject) => {
                this.db.run(sql, params, function (err) {
                    if (err) reject(err);
                    else resolve({ changes: this.changes });
                });
            });
        const dbAll = (sql, params = []) =>
            new Promise((resolve, reject) => {
                this.db.all(sql, params, (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            });

        const _tP = this._tenantWhere('i');
        const rowsAll = await dbAll(
            `SELECT p.id, p.invoice_id, p.amount, p.commission_amount, p.payment_method, p.reference_number, p.notes, p.payment_date,
                    COALESCE(p.remittance_net_applied, 0) as remittance_net_applied,
                    COALESCE(i.amount, 0) as invoice_amount, COALESCE(p.discount_amount, 0) as discount_amount
             FROM payments p
             INNER JOIN invoices i ON i.id = p.invoice_id
             WHERE p.collector_id = ?
               AND p.payment_type = 'collector'
               AND ${sqlCollectorCashRemittancePending('p')}${_tP.sql}
             ORDER BY datetime(COALESCE(p.payment_date, '1970-01-01')) ASC, p.id ASC`,
            [collectorIdNum, ..._tP.params]
        );
        const rows = (rowsAll || []).filter(
            (r) =>
                paymentEligibleForCollectorRemittance(r) &&
                paymentRemittancePoolRp(r) - (Number(r.remittance_net_applied) || 0) > 0.009
        );
        const normalized = rows.map((r) => {
            const poolRp = paymentRemittancePoolRp(r);
            const poolCents = Math.round(poolRp * 100);
            const appliedCents = Math.round((Number(r.remittance_net_applied) || 0) * 100);
            const pendingNetCents = Math.max(0, poolCents - appliedCents);
            return { ...r, _poolCents: poolCents, _appliedCents: appliedCents, _pendingNetCents: pendingNetCents };
        });
        const pendingNetCents = normalized.reduce((s, row) => s + row._pendingNetCents, 0);
        if (pendingNetCents <= 0) {
            throw new Error('Tidak ada sisa setoran untuk kolektor ini');
        }
        if (targetCents > pendingNetCents + 1) {
            const maxRp = pendingNetCents / 100;
            throw new Error(
                `Jumlah setoran (Rp ${targetNet.toLocaleString('id-ID')}) melebihi sisa belum setor (Rp ${maxRp.toLocaleString('id-ID')})`
            );
        }

        let rowsTouched = 0;
        let remaining = targetCents;
        for (const row of normalized) {
            if (remaining <= 0) break;
            if (row._pendingNetCents <= 0) continue;
            if (remaining >= row._pendingNetCents) {
                const newAppliedRp = row._poolCents / 100;
                await dbRun(
                    `UPDATE payments SET
                        remittance_net_applied = ?,
                        remittance_status = 'remitted',
                        remittance_date = ?,
                        remittance_notes = ?
                     WHERE id = ?`,
                    [newAppliedRp, remitDate, noteStr, row.id]
                );
                remaining -= row._pendingNetCents;
                rowsTouched += 1;
            } else {
                const newAppliedCents = row._appliedCents + remaining;
                const newAppliedRp = newAppliedCents / 100;
                await dbRun(
                    `UPDATE payments SET
                        remittance_net_applied = ?,
                        remittance_status = 'pending',
                        remittance_notes = CASE WHEN TRIM(?) != '' THEN ? ELSE remittance_notes END
                     WHERE id = ?`,
                    [newAppliedRp, noteStr, noteStr, row.id]
                );
                rowsTouched += 1;
                remaining = 0;
                break;
            }
        }
        if (remaining > 0) {
            throw new Error('Alokasi setoran tidak selesai; coba ulangi dengan jumlah yang lebih kecil');
        }
        return { updatedPayments: rowsTouched };
    }

    /**
     * Koreksi entri riwayat setoran (jumlah, kolektor, tanggal, metode, catatan).
     * Setoran tunai: sesuaikan ulang alokasi di tabel payments.
     * Transfer otomatis ke kantor: hanya perbarui log riwayat.
     */
    async updateCollectorRemittanceReceipt(receiptId, patch = {}) {
        await this.ensureCollectorRemittanceReceiptsTable();
        const existing = await this.getCollectorRemittanceReceiptById(receiptId);
        if (!existing) throw new Error('Riwayat setoran tidak ditemukan');

        const oldAmount = Number(existing.amount) || 0;
        const oldCollectorId = Number(existing.collector_id);
        const newCollectorId =
            patch.collector_id != null && patch.collector_id !== ''
                ? parseInt(String(patch.collector_id), 10)
                : oldCollectorId;
        const newAmount =
            patch.amount_net != null && patch.amount_net !== ''
                ? Number(patch.amount_net)
                : patch.amount != null && patch.amount !== ''
                  ? Number(patch.amount)
                  : oldAmount;
        const newMethod =
            patch.payment_method != null ? String(patch.payment_method).trim() : String(existing.payment_method || '');
        const newNotes = patch.notes != null ? String(patch.notes) : String(existing.notes || '');
        const newReceivedAt = patch.received_at != null ? String(patch.received_at) : String(existing.received_at || '');

        if (!Number.isFinite(newCollectorId) || newCollectorId <= 0) {
            throw new Error('Kolektor tidak valid');
        }
        if (!Number.isFinite(newAmount) || newAmount <= 0) {
            throw new Error('Jumlah setoran harus lebih dari 0');
        }
        if (!newMethod) throw new Error('Metode penerimaan wajib diisi');
        if (!newReceivedAt) throw new Error('Tanggal penerimaan wajib diisi');

        const isAutoTransfer = this._isAutoOfficeTransferReceipt(existing);
        const newIsTransfer = isCollectorTransferPaymentMethod(newMethod);

        if (!isAutoTransfer) {
            if (oldAmount > 0.009) {
                await this._rollbackCollectorRemittanceNet(oldCollectorId, oldAmount);
            }
            if (!newIsTransfer && newAmount > 0.009) {
                await this._applyCollectorRemittanceAllocation(
                    newCollectorId,
                    newAmount,
                    newReceivedAt,
                    newNotes
                );
            }
        }

        await new Promise((resolve, reject) => {
            this.db.run(
                `UPDATE collector_remittance_receipts SET
                    collector_id = ?,
                    amount_net = ?,
                    payment_method = ?,
                    notes = ?,
                    received_at = ?,
                    updated_at = datetime('now','localtime')
                 WHERE id = ?`,
                [newCollectorId, newAmount, newMethod, newNotes, newReceivedAt, receiptId],
                (err) => (err ? reject(err) : resolve())
            );
        });
        try {
            await this.syncIncomeFromRemittanceReceipt(receiptId);
        } catch (syncErr) {
            console.error('[billing] sync income after remittance update:', syncErr.message);
        }
        return { success: true, id: receiptId };
    }

    /**
     * Hapus entri riwayat setoran. Setoran tunai: kembalikan alokasi payments.
     * Transfer otomatis ke kantor: kembalikan status pembayaran jika terhubung payment_id.
     */
    async deleteCollectorRemittanceReceipt(receiptId) {
        await this.ensureCollectorRemittanceReceiptsTable();
        await this._ensureRemittanceReceiptPaymentIdColumn();
        await this._ensureIncomeSourceColumns();
        await this._ensureRemittanceNetAppliedColumn();

        const id = parseInt(String(receiptId), 10);
        if (!Number.isFinite(id) || id <= 0) {
            throw new Error('ID riwayat tidak valid');
        }

        const existing = await this.getCollectorRemittanceReceiptById(id);
        if (!existing) throw new Error('Riwayat setoran tidak ditemukan');

        const isAutoTransfer = this._isAutoOfficeTransferReceipt(existing);
        const amount = Number(existing.amount) || 0;
        const collectorId = Number(existing.collector_id);
        const paymentId =
            existing.payment_id != null && Number.isFinite(Number(existing.payment_id))
                ? Number(existing.payment_id)
                : null;

        if (isAutoTransfer) {
            if (paymentId > 0) {
                await new Promise((resolve, reject) => {
                    this.db.run(
                        `UPDATE payments SET
                            remittance_status = NULL,
                            remittance_date = NULL,
                            remittance_notes = NULL,
                            remittance_net_applied = 0
                         WHERE id = ? AND IFNULL(payment_type, 'collector') = 'collector'`,
                        [paymentId],
                        (err) => (err ? reject(err) : resolve())
                    );
                });
            }
        } else if (amount > 0.009 && Number.isFinite(collectorId) && collectorId > 0) {
            const appliedSum = await new Promise((resolve, reject) => {
                this.db.get(
                    `SELECT COALESCE(SUM(COALESCE(remittance_net_applied, 0)), 0) AS total
                     FROM payments
                     WHERE collector_id = ?
                       AND IFNULL(payment_type, 'collector') = 'collector'
                       AND NOT ${sqlPaymentMethodIsTransfer('payments')}`,
                    [collectorId],
                    (err, row) => (err ? reject(err) : resolve(Number(row?.total) || 0))
                );
            });
            if (appliedSum + 0.01 >= amount) {
                await this._rollbackCollectorRemittanceNet(collectorId, amount);
            }
        }

        await this.deleteIncomeByRemittanceReceiptId(id);

        const deleted = await new Promise((resolve, reject) => {
            this.db.run('DELETE FROM collector_remittance_receipts WHERE id = ?', [id], function (err) {
                if (err) reject(err);
                else resolve(this.changes || 0);
            });
        });
        if (!deleted) throw new Error('Gagal menghapus riwayat setoran');

        return { success: true, id, deleted: true };
    }

    /**
     * Riwayat penerimaan setoran untuk export (batas aman, filter periode opsional).
     * month/year = 'all' atau kosong → tanpa filter tanggal.
     */
    async getCollectorRemittanceReceiptsExported({ limit = 8000, month = null, year = null, collector_id = null } = {}) {
        return this.getCollectorRemittanceReceipts({ limit, month, year, collector_id });
    }

    /**
     * Bangun ulang remittance_net_applied dari riwayat setoran kasir (sumber kebenaran).
     * Transfer pelanggan→kantor (auto) tidak diikutkan.
     */
    async reconcileCollectorCashRemittanceFromReceipts(collectorId) {
        const collectorIdNum = parseInt(String(collectorId), 10);
        if (!Number.isFinite(collectorIdNum) || collectorIdNum <= 0) {
            throw new Error('ID kolektor tidak valid');
        }
        await this.ensureCollectorRemittanceReceiptsTable();
        await this._ensureRemittanceNetAppliedColumn();
        await this._ensurePaymentsDiscountColumn();

        const dbRun = (sql, params = []) =>
            new Promise((resolve, reject) => {
                this.db.run(sql, params, function (err) {
                    if (err) reject(err);
                    else resolve({ changes: this.changes });
                });
            });
        const dbAll = (sql, params = []) =>
            new Promise((resolve, reject) => {
                this.db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
            });

        // Reset alokasi tunai (jangan sentuh pembayaran transfer pelanggan)
        await dbRun(
            `UPDATE payments
             SET remittance_net_applied = 0,
                 remittance_status = 'pending',
                 remittance_date = NULL,
                 remittance_notes = NULL
             WHERE collector_id = ?
               AND payment_type = 'collector'
               AND NOT ${sqlPaymentMethodIsTransfer('payments')}`,
            [collectorIdNum]
        );

        const receipts = await dbAll(
            `SELECT id, amount_net, received_at, notes, payment_method
             FROM collector_remittance_receipts
             WHERE collector_id = ?
               AND payment_id IS NULL
               AND LOWER(COALESCE(notes, '')) NOT LIKE '%transfer langsung ke rekening kantor%'
             ORDER BY datetime(COALESCE(received_at, created_at)) ASC, id ASC`,
            [collectorIdNum]
        );

        let appliedTotal = 0;
        for (const receipt of receipts) {
            const amt = Number(receipt.amount_net) || 0;
            if (amt <= 0) continue;
            const remitDate = receipt.received_at || new Date().toISOString();
            const noteStr = String(receipt.notes || '').trim() || `Rekonsiliasi setoran #${receipt.id}`;
            await this._applyCollectorRemittanceAllocation(collectorIdNum, amt, remitDate, noteStr);
            appliedTotal += amt;
        }

        return {
            success: true,
            collector_id: collectorIdNum,
            receipts: receipts.length,
            applied_total: appliedTotal
        };
    }

    async insertCollectorRemittanceReceipt({
        collector_id,
        amount_net,
        payment_method,
        notes,
        received_at,
        payment_id = null
    }) {
        await this.ensureCollectorRemittanceReceiptsTable();
        await this._ensureRemittanceReceiptPaymentIdColumn();
        const pid =
            payment_id != null && Number.isFinite(Number(payment_id)) && Number(payment_id) > 0
                ? Number(payment_id)
                : null;
        const self = this;
        const { getTenantId, hasTenantContext } = require('./platform/tenantContext');
        const tenantId = hasTenantContext() ? getTenantId() : 1;
        return new Promise((resolve, reject) => {
            this.db.run(
                `INSERT INTO collector_remittance_receipts (collector_id, amount_net, payment_method, notes, received_at, payment_id, tenant_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    collector_id,
                    Number(amount_net) || 0,
                    payment_method != null ? String(payment_method) : '',
                    notes != null ? String(notes) : '',
                    received_at || new Date().toISOString(),
                    pid,
                    tenantId
                ],
                function (err) {
                    if (err) return reject(err);
                    const receiptId = this.lastID;
                    self
                        .syncIncomeFromRemittanceReceipt(receiptId)
                        .catch((syncErr) => {
                            console.error('[billing] sync income from remittance receipt:', syncErr.message);
                        })
                        .finally(() => resolve({ id: receiptId }));
                }
            );
        });
    }

    // Method untuk mencatat remittance (update status di payments) — mendukung setoran parsial sesuai jumlah di form (FIFO).
    async recordCollectorRemittance(remittanceData) {
        const { collector_id, amount, payment_method, notes, remittance_date } = remittanceData;
        const remitDate = remittance_date || new Date().toISOString();
        const noteStr = notes != null ? String(notes) : '';
        const collectorIdNum = parseInt(String(collector_id), 10);
        const targetNet = Number(amount);

        if (!Number.isFinite(collectorIdNum) || collectorIdNum <= 0) {
            throw new Error('ID kolektor tidak valid');
        }
        if (!Number.isFinite(targetNet) || targetNet <= 0) {
            throw new Error('Jumlah setoran harus lebih dari 0');
        }

        await this._ensurePaymentsDiscountColumn();
        await this._ensureRemittanceNetAppliedColumn();

        const alloc = await this._applyCollectorRemittanceAllocation(
            collectorIdNum,
            targetNet,
            remitDate,
            noteStr
        );
        const rowsTouched = alloc.updatedPayments || 0;

        let receiptLogId = null;
        try {
            const rec = await this.insertCollectorRemittanceReceipt({
                collector_id: collectorIdNum,
                amount_net: targetNet,
                payment_method,
                notes: noteStr,
                received_at: remitDate
            });
            receiptLogId = rec && rec.id != null ? rec.id : null;
        } catch (logErr) {
            console.error('[billing] Gagal mencatat riwayat setoran (alokasi payments sudah selesai):', logErr.message);
        }
        if (receiptLogId != null) {
            setImmediate(() => {
                try {
                    const cfn = require('./collectorFieldNotifications');
                    cfn.notifyAdminRemittanceRecorded(collectorIdNum, receiptLogId, targetNet);
                } catch (_) {}
            });
        }

        return {
            success: true,
            updatedPayments: rowsTouched,
            splitPayment: false,
            ...remittanceData
        };
    }

    async getPaymentTransactions(invoiceId = null) {
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT pgt.*, i.invoice_number, c.name as customer_name
                FROM payment_gateway_transactions pgt
                JOIN invoices i ON pgt.invoice_id = i.id
                JOIN customers c ON i.customer_id = c.id
            `;

            const params = [];
            if (invoiceId) {
                sql += ' WHERE pgt.invoice_id = ?';
                params.push(invoiceId);
            }

            sql += ' ORDER BY pgt.created_at DESC';

            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async getGatewayStatus() {
        return this.paymentGateway.getGatewayStatus();
    }

    // Send payment success notification
    async sendPaymentSuccessNotification(customer, invoice) {
        try {
            logger.info(`[NOTIFICATION] Sending payment success notification to ${customer.phone} for invoice ${invoice.invoice_number}`);
            
            // Use WhatsApp notification manager with template support
            const whatsappNotifications = require('./whatsapp-notifications');
            
            // Check if this is a member invoice
            const isMemberInvoice = invoice.member_id !== null && invoice.member_id !== undefined;
            
            if (isMemberInvoice) {
                // Use member payment notification
                const member = await this.getMemberById(invoice.member_id);
                if (member) {
                    // Get payment details
                    const payments = await this.getPayments();
                    const payment = payments.find(p => p.invoice_id === invoice.id);
                    
                    // Get member package
                    const packageData = await this.getMemberPackageById(invoice.package_id);
                    
                    const data = {
                        customer_name: member.name,
                        invoice_number: invoice.invoice_number,
                        amount: whatsappNotifications.formatCurrency(invoice.amount),
                        payment_method: payment?.payment_method || 'Online',
                        payment_date: payment?.payment_date ? whatsappNotifications.formatDate(payment.payment_date) : whatsappNotifications.formatDate(new Date()),
                        reference_number: payment?.reference_number || '-',
                        package_name: packageData?.name || '-',
                        package_speed: packageData?.speed || '-'
                    };
                    
                    return await whatsappNotifications.sendPaymentReceivedNotification(member.phone, data);
                }
            } else {
                // Use customer payment notification
                const packageData = await this.getPackageById(invoice.package_id);
                
                // Get payment details
                const payments = await this.getPayments();
                const payment = payments.find(p => p.invoice_id === invoice.id);
                
                const data = {
                    customer_name: customer.name,
                    invoice_number: invoice.invoice_number,
                    amount: whatsappNotifications.formatCurrency(invoice.amount),
                    payment_method: payment?.payment_method || 'Online',
                    payment_date: payment?.payment_date ? whatsappNotifications.formatDate(payment.payment_date) : whatsappNotifications.formatDate(new Date()),
                    reference_number: payment?.reference_number || '-',
                    package_name: packageData?.name || '-',
                    package_speed: packageData?.speed || '-'
                };
                
                return await whatsappNotifications.sendPaymentReceivedNotification(customer.phone, data);
            }
        } catch (error) {
            logger.error(`[NOTIFICATION] Error sending payment success notification to ${customer.phone}:`, error);
            return false;
        }
    }

    // Fungsi untuk mendapatkan statistik laporan keuangan voucher
    // Menggunakan tabel voucher_revenue (bukan invoices), karena invoice hanya untuk pelanggan PPPoE
    async getVoucherReportStats(startDate, endDate) {
        // Keperluan backward compat: gunakan getVoucherInvoices untuk statistik
        const invoices = await this.getVoucherInvoices(startDate, endDate);
        return this.calculateVoucherStats(invoices);
    }

    // Fungsi untuk mendapatkan statistik laporan keuangan PPPoE
    async getPPPoEReportStats(startDate, endDate) {
        const _t = this._tenantWhere();
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT 
                    COUNT(*) as total_invoices,
                    SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) as paid_invoices,
                    SUM(CASE WHEN status = 'unpaid' THEN 1 ELSE 0 END) as unpaid_invoices,
                    COALESCE(SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END), 0) as total_revenue,
                    COALESCE(SUM(CASE WHEN status = 'unpaid' THEN amount ELSE 0 END), 0) as unpaid_amount,
                    COUNT(DISTINCT customer_id) as total_customers,
                    COUNT(DISTINCT CASE WHEN status = 'paid' THEN customer_id ELSE NULL END) as paid_customers
                FROM invoices
                WHERE (invoice_type != 'voucher' OR invoice_type IS NULL)
                AND DATE(created_at) >= ? AND DATE(created_at) <= ?${_t.sql}
            `;
            
            this.db.get(sql, [startDate, endDate, ..._t.params], (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve({
                        total_invoices: parseInt(row.total_invoices) || 0,
                        paid_invoices: parseInt(row.paid_invoices) || 0,
                        unpaid_invoices: parseInt(row.unpaid_invoices) || 0,
                        total_revenue: parseFloat(row.total_revenue) || 0,
                        unpaid_amount: parseFloat(row.unpaid_amount) || 0,
                        total_customers: parseInt(row.total_customers) || 0,
                        paid_customers: parseInt(row.paid_customers) || 0
                    });
                }
            });
        });
    }

    // Fungsi untuk mendapatkan daftar voucher revenue dengan filter tanggal
    // Menggunakan tabel voucher_revenue (bukan invoices), karena invoice hanya untuk pelanggan PPPoE
    async getVoucherInvoices(startDate, endDate, options = {}) {
        const { getTenantId, hasTenantContext } = require('./platform/tenantContext');
        const tenantId = options.tenantId != null
            ? options.tenantId
            : (hasTenantContext() ? getTenantId() : null);
        return new Promise(async (resolve, reject) => {
            try {
                logger.info(`getVoucherInvoices called: startDate=${startDate}, endDate=${endDate}, tenantId=${tenantId}`);
                
                // Dapatkan semua voucher revenue dari billing.db
                let sql = `
                    SELECT 
                        id,
                        username as voucher_username,
                        price as amount,
                        profile,
                        created_at,
                        used_at,
                        status,
                        usage_count,
                        notes
                    FROM voucher_revenue
                    WHERE date(created_at) >= date(?)
                    AND date(created_at) <= date(?)
                `;
                
                const params = [startDate, endDate];
                if (tenantId != null) {
                    sql += ' AND tenant_id = ?';
                    params.push(tenantId);
                }
                
                sql += ` ORDER BY created_at DESC`;
                
                logger.info(`Executing SQL: ${sql} with params: [${params.join(', ')}]`);
                
                this.db.all(sql, params, async (err, voucherRows) => {
                    if (err) {
                        logger.error(`Error getting voucher revenue: ${err.message}`);
                        reject(err);
                        return;
                    }
                    
                    logger.info(`Found ${voucherRows ? voucherRows.length : 0} voucher revenue rows from database`);
                    
                    // Optimasi: Query radacct sekali saja untuk semua voucher menggunakan batch query
                    // Jangan query per voucher karena sangat lambat!
                    try {
                        const { getRadiusConnection } = require('./mikrotik');
                        const conn = await getRadiusConnection();
                        
                        // Ambil semua username dari voucherRows
                        const usernames = (voucherRows || []).map(v => v.voucher_username).filter(u => u);
                        
                        if (usernames.length === 0) {
                            await conn.end();
                            resolve(voucherRows || []);
                            return;
                        }
                        
                        // Batch query: ambil semua usage info sekaligus dengan satu query
                        const placeholders = usernames.map(() => '?').join(',');
                        const [usageRows] = await conn.execute(`
                            SELECT 
                                username,
                                MIN(acctstarttime) as first_used_at,
                                MAX(acctstoptime) as last_used_at,
                                COUNT(*) as usage_count
                            FROM radacct
                            WHERE username IN (${placeholders})
                            AND acctstarttime IS NOT NULL
                            GROUP BY username
                        `, usernames);
                        
                        await conn.end();
                        
                        // Buat map untuk lookup cepat
                        const usageMap = new Map();
                        (usageRows || []).forEach(usage => {
                            usageMap.set(usage.username, {
                                first_used_at: usage.first_used_at || null,
                                last_used_at: usage.last_used_at || null,
                                usage_count: parseInt(usage.usage_count) || 0
                            });
                        });
                        
                        // Helper untuk menentukan status penggunaan
                        const normalizeUsageInfo = (voucher) => {
                            const usage = usageMap.get(voucher.voucher_username);
                            const fallbackFirstUsed = (voucher.used_at && voucher.used_at !== '0000-00-00 00:00:00') ? voucher.used_at : null;
                            const firstUsedAt = usage && usage.first_used_at ? usage.first_used_at : fallbackFirstUsed;
                            const usageCount = usage ? usage.usage_count : (voucher.usage_count || 0);
                            const numericUsage = parseInt(usageCount, 10) || 0;
                            const hasUsage = numericUsage > 0 || (firstUsedAt && firstUsedAt !== '0000-00-00 00:00:00');
                            const statusFromDb = (voucher.status || '').toLowerCase();
                            const isPaid = statusFromDb === 'paid' || hasUsage;
                            
                            return {
                                ...voucher,
                                first_used_at: firstUsedAt,
                                last_used_at: usage && usage.last_used_at ? usage.last_used_at : (voucher.used_at || null),
                                usage_count: numericUsage,
                                computed_status: isPaid ? 'paid' : 'unpaid',
                                usage_status_label: isPaid ? 'Sudah Digunakan' : 'Belum Digunakan',
                                usage_status_badge: isPaid ? 'success' : 'secondary'
                            };
                        };
                        
                        const vouchersWithUsage = (voucherRows || []).map(normalizeUsageInfo);
                        
                        logger.info(`Returning ${vouchersWithUsage.length} vouchers with usage info (batch query)`);
                        resolve(vouchersWithUsage || []);
                    } catch (radiusError) {
                        logger.error(`Error connecting to RADIUS: ${radiusError.message}`);
                        logger.info(`Returning ${voucherRows ? voucherRows.length : 0} vouchers from database only`);
                        // Jika error, tetap return data dari voucher_revenue dengan normalisasi status dasar
                        const fallback = (voucherRows || []).map(voucher => {
                            const fallbackFirstUsed = (voucher.used_at && voucher.used_at !== '0000-00-00 00:00:00') ? voucher.used_at : null;
                            const numericUsage = parseInt(voucher.usage_count || 0, 10) || 0;
                            const hasUsage = numericUsage > 0 || Boolean(fallbackFirstUsed);
                            const isPaid = (voucher.status || '').toLowerCase() === 'paid' || hasUsage;
                            return {
                                ...voucher,
                                first_used_at: fallbackFirstUsed,
                                last_used_at: fallbackFirstUsed,
                                usage_count: numericUsage,
                                computed_status: isPaid ? 'paid' : 'unpaid',
                                usage_status_label: isPaid ? 'Sudah Digunakan' : 'Belum Digunakan',
                                usage_status_badge: isPaid ? 'success' : 'secondary'
                            };
                        });
                        resolve(fallback);
                    }
                });
            } catch (error) {
                logger.error(`Error in getVoucherInvoices: ${error.message}`);
                reject(error);
            }
        });
    }

    // Fungsi untuk mendapatkan daftar invoice PPPoE dengan filter tanggal
    async getPPPoEInvoices(startDate, endDate, status = null) {
        const _tI = this._tenantWhere('i');
        return new Promise((resolve, reject) => {
            let sql = `
                SELECT 
                    i.*,
                    c.name as customer_name,
                    c.username as customer_username,
                    c.phone as customer_phone,
                    p.name as package_name,
                    p.speed as package_speed
                FROM invoices i
                LEFT JOIN customers c ON i.customer_id = c.id
                LEFT JOIN packages p ON i.package_id = p.id
                WHERE (i.invoice_type != 'voucher' OR i.invoice_type IS NULL)
                AND DATE(i.created_at) >= ? AND DATE(i.created_at) <= ?${_tI.sql}
            `;
            
            const params = [startDate, endDate, ..._tI.params];
            
            if (status) {
                sql += ` AND i.status = ?`;
                params.push(status);
            }
            
            sql += ` ORDER BY i.created_at DESC`;
            
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows || []);
                }
            });
        });
    }
}

// Create singleton instance
const billingManager = new BillingManager();

billingManager.calculateVoucherStats = function(invoices = []) {
    const totalVouchers = invoices.length;
    const paidInvoices = invoices.filter(inv => inv.computed_status === 'paid');
    const unpaidInvoices = invoices.filter(inv => inv.computed_status !== 'paid');
    
    const toNumber = (value) => {
        const num = parseFloat(value);
        return Number.isFinite(num) ? num : 0;
    };
    
    const totalRevenue = paidInvoices.reduce((sum, inv) => sum + toNumber(inv.amount || inv.price || 0), 0);
    const unpaidAmount = unpaidInvoices.reduce((sum, inv) => sum + toNumber(inv.amount || inv.price || 0), 0);
    const averagePrice = paidInvoices.length > 0 ? totalRevenue / paidInvoices.length : 0;
    
    return {
        total_vouchers: totalVouchers,
        paid_vouchers: paidInvoices.length,
        unpaid_vouchers: unpaidInvoices.length,
        total_revenue: totalRevenue,
        unpaid_amount: unpaidAmount,
        average_price: averagePrice
    };
};

billingManager.filterVoucherInvoicesByStatus = function(invoices = [], status = 'all') {
    if (!status || status === 'all') return invoices;
    const normalizedStatus = status.toLowerCase();
    return invoices.filter(inv => (inv.computed_status || '').toLowerCase() === normalizedStatus);
};

billingManager.normalizeVoucherDate = function(dateValue) {
    if (!dateValue) {
        return new Date().toISOString();
    }

    if (dateValue instanceof Date) {
        return dateValue.toISOString();
    }

    if (typeof dateValue === 'string') {
        let normalized = dateValue.trim();
        if (!normalized) {
            return new Date().toISOString();
        }

        // Replace space with T for ISO compliance
        if (/^\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2}$/.test(normalized)) {
            normalized = normalized.replace(' ', 'T');
        }

        const parsed = new Date(normalized);
        if (!Number.isNaN(parsed.getTime())) {
            return parsed.toISOString();
        }

        // Fallback: assume local time string
        const fallback = normalized.replace(' ', 'T');
        const parsedFallback = new Date(fallback);
        if (!Number.isNaN(parsedFallback.getTime())) {
            return parsedFallback.toISOString();
        }
    }

    return new Date().toISOString();
};

billingManager.buildVoucherTransactions = function(voucherInvoices = []) {
    return voucherInvoices
        .filter(inv => (inv.computed_status || '').toLowerCase() === 'paid')
        .map(inv => {
            const amount = parseFloat(inv.amount || inv.price || 0) || 0;
            const dateSource = inv.first_used_at || inv.used_at || inv.created_at;
            const normalizedDate = this.normalizeVoucherDate(dateSource);
            const descriptionParts = [`Voucher ${inv.voucher_username}`];
            if (inv.profile) {
                descriptionParts.push(`(${inv.profile})`);
            }
            return {
                type: 'income',
                date: normalizedDate,
                amount,
                payment_method: 'voucher',
                gateway_name: 'Voucher',
                invoice_number: inv.invoice_number || `VCHR-${inv.voucher_username}`,
                customer_name: inv.voucher_username,
                customer_phone: '',
                description: descriptionParts.join(' '),
                notes: inv.notes || '',
                collector_name: '',
                commission_amount: 0
            };
        });
};

// ========== MEMBER PACKAGE MANAGEMENT ==========

billingManager.createMemberPackage = function(packageData) {
    const tenantIdForRow = this._resolveTenantIdForInsert(packageData && packageData.tenant_id);
    return new Promise((resolve, reject) => {
        const { 
            name, speed, price, tax_rate, description, hotspot_profile, 
            upload_limit, download_limit, burst_limit_upload, burst_limit_download, 
            burst_threshold, burst_time 
        } = packageData;
        
        const sql = `INSERT INTO member_packages (name, speed, price, tax_rate, description, hotspot_profile, upload_limit, download_limit, burst_limit_upload, burst_limit_download, burst_threshold, burst_time, is_active, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`;
        
        this.db.run(sql, [
            name, 
            speed, 
            price, 
            tax_rate || 11.00, 
            description || null, 
            hotspot_profile || 'default',
            upload_limit || null,
            download_limit || null,
            burst_limit_upload || null,
            burst_limit_download || null,
            burst_threshold || null,
            burst_time || null,
            tenantIdForRow
        ], function(err) {
            if (err) {
                reject(err);
            } else {
                resolve({ id: this.lastID, tenant_id: tenantIdForRow, ...packageData });
            }
        });
    });
};

billingManager.getAllMemberPackages = function(activeOnly = false) {
    return new Promise((resolve, reject) => {
        const _t = this._tenantWhere();
        const sql = activeOnly 
            ? `SELECT * FROM member_packages WHERE is_active = 1${_t.sql} ORDER BY name ASC`
            : `SELECT * FROM member_packages WHERE 1=1${_t.sql} ORDER BY name ASC`;
        this.db.all(sql, _t.params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
};

billingManager.getMemberPackageById = function(id) {
    return new Promise((resolve, reject) => {
        const sql = `SELECT * FROM member_packages WHERE id = ?`;
        
        this.db.get(sql, [id], (err, row) => {
            if (err) {
                reject(err);
            } else {
                resolve(row || null);
            }
        });
    });
};

billingManager.updateMemberPackage = function(id, packageData) {
    return new Promise((resolve, reject) => {
        const { 
            name, speed, price, tax_rate, description, hotspot_profile,
            upload_limit, download_limit, burst_limit_upload, burst_limit_download, 
            burst_threshold, burst_time 
        } = packageData;
        
        const sql = `UPDATE member_packages SET 
            name = ?, speed = ?, price = ?, tax_rate = ?, description = ?, hotspot_profile = ?, 
            upload_limit = ?, download_limit = ?, burst_limit_upload = ?, burst_limit_download = ?,
            burst_threshold = ?, burst_time = ?
            WHERE id = ?`;
        
        this.db.run(sql, [
            name, 
            speed, 
            price, 
            tax_rate || 11.00, 
            description, 
            hotspot_profile || 'default',
            upload_limit || null,
            download_limit || null,
            burst_limit_upload || null,
            burst_limit_download || null,
            burst_threshold || null,
            burst_time || null,
            id
        ], function(err) {
            if (err) {
                reject(err);
            } else {
                resolve({ id, ...packageData });
            }
        });
    });
};

billingManager.deleteMemberPackage = function(id) {
    return new Promise((resolve, reject) => {
        const sql = `UPDATE member_packages SET is_active = 0 WHERE id = ?`;
        
        this.db.run(sql, [id], function(err) {
            if (err) {
                reject(err);
            } else {
                resolve({ id, deleted: true });
            }
        });
    });
};

// ========== MEMBER MANAGEMENT ==========

billingManager.createMember = function(memberData) {
    const tenantIdForRow = this._resolveTenantIdForInsert(memberData && memberData.tenant_id);
    return new Promise((resolve, reject) => {
        const { 
            name, username, phone, hotspot_username, email, address, 
            package_id, hotspot_profile, status, server_hotspot,
            auto_suspension, billing_day, latitude, longitude,
            ktp_photo_path, house_photo_path
        } = memberData;
        
        // Generate username jika tidak ada
        // PENTING: username tidak boleh null karena diperlukan untuk suspension
        // Jika username null, akan menyebabkan error NOT NULL constraint saat update status
        const finalUsername = username || this.generateUsername(phone);
        const finalHotspotUsername = hotspot_username || finalUsername;
        
        // Normalisasi billing_day (1-28)
        const normBillingDay = Math.min(Math.max(parseInt(billing_day ?? 15, 10) || 15, 1), 28);
        const finalStatus = (status !== undefined && status !== null && status !== '') ? status : 'active';
        
        // PENTING: auto_suspension default 1 (enabled) untuk memastikan suspension bekerja
        // Jika auto_suspension = 0, member tidak akan diisolir otomatis meskipun invoice terlambat
        const finalAutoSuspension = auto_suspension !== undefined ? auto_suspension : 1;
        
        const sql = `INSERT INTO members (username, name, phone, hotspot_username, email, address, area, package_id, hotspot_profile, status, server_hotspot, auto_suspension, billing_day, latitude, longitude, ktp_photo_path, house_photo_path, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
        
        // Default coordinates untuk Jakarta jika tidak ada koordinat
        const finalLatitude = latitude !== undefined ? parseFloat(latitude) : -6.2088;
        const finalLongitude = longitude !== undefined ? parseFloat(longitude) : 106.8456;
        
        this.db.run(sql, [
            finalUsername, 
            name, 
            phone, 
            finalHotspotUsername, 
            email || null, 
            address || null, 
            memberData.area || null,
            package_id, 
            hotspot_profile || null, 
            finalStatus,
            server_hotspot || null,
            finalAutoSuspension,
            normBillingDay,
            finalLatitude,
            finalLongitude,
            ktp_photo_path || null,
            house_photo_path || null,
            tenantIdForRow
        ], function(err) {
            if (err) {
                reject(err);
            } else {
                resolve({ id: this.lastID, tenant_id: tenantIdForRow, ...memberData });
            }
        });
    });
};

billingManager.getAllMembers = function(filters = {}) {
    return new Promise((resolve, reject) => {
        let sql = `SELECT m.*, mp.name as package_name, mp.speed as package_speed, mp.price as package_price 
                   FROM members m 
                   LEFT JOIN member_packages mp ON m.package_id = mp.id
                   LEFT JOIN collector_assignments ca ON ca.member_id = m.id`;
        
        const conditions = [];
        const params = [];
        
        if (filters.status) {
            conditions.push('m.status = ?');
            params.push(filters.status);
        }
        
        if (filters.package_id) {
            conditions.push('m.package_id = ?');
            params.push(filters.package_id);
        }
        
        if (filters.search) {
            conditions.push('(m.name LIKE ? OR m.phone LIKE ? OR m.hotspot_username LIKE ? OR m.username LIKE ?)');
            const searchTerm = `%${filters.search}%`;
            params.push(searchTerm, searchTerm, searchTerm, searchTerm);
        }
        
        if (filters.area) {
            conditions.push('m.area = ?');
            params.push(filters.area);
        }

        if (filters.collector_id) {
            conditions.push('ca.collector_id = ?');
            params.push(filters.collector_id);
        }

        // Filter status pembayaran (Lunas/Belum Lunas) - Member
        if (filters.payment_status === 'paid') {
            conditions.push(`NOT EXISTS (
                SELECT 1 FROM invoices i 
                WHERE i.member_id = m.id 
                AND i.status = 'unpaid'
            ) AND EXISTS (
                SELECT 1 FROM invoices i 
                WHERE i.member_id = m.id 
                AND i.status = 'paid'
            )`);
        } else if (filters.payment_status === 'unpaid') {
            conditions.push(`EXISTS (
                SELECT 1 FROM invoices i 
                WHERE i.member_id = m.id 
                AND i.status = 'unpaid'
            )`);
        }

        const _t = this._tenantWhere('m');
        if (_t.sql) {
            conditions.push('m.tenant_id = ?');
            params.push(..._t.params);
        }
        
        if (conditions.length > 0) {
            sql += ' WHERE ' + conditions.join(' AND ');
        }
        
        sql += ' ORDER BY m.join_date DESC';
        
        // Pagination logic if needed
        if (filters.limit) {
            sql += ' LIMIT ?';
            params.push(parseInt(filters.limit));
            if (filters.offset) {
                sql += ' OFFSET ?';
                params.push(parseInt(filters.offset));
            }
        }
        
        this.db.all(sql, params, (err, rows) => {
            if (err) {
                reject(err);
            } else {
                resolve(rows || []);
            }
        });
    });
};

billingManager.getMemberById = function(id) {
    return new Promise((resolve, reject) => {
        const sql = `SELECT m.*, mp.name as package_name, mp.speed as package_speed, mp.price as package_price 
                     FROM members m 
                     LEFT JOIN member_packages mp ON m.package_id = mp.id 
                     WHERE m.id = ?`;
        
        this.db.get(sql, [id], (err, row) => {
            if (err) {
                reject(err);
            } else {
                resolve(row || null);
            }
        });
    });
};

billingManager.getMemberByPhone = function(phone) {
    return new Promise((resolve, reject) => {
        // Normalize phone number to try multiple formats
        const normalizePhone = (input) => {
            if (!input) return '';
            let s = String(input).replace(/[^0-9+]/g, '');
            if (s.startsWith('+')) s = s.slice(1);
            if (s.startsWith('0')) return '62' + s.slice(1);
            if (s.startsWith('62')) return s;
            if (/^8[0-9]{7,13}$/.test(s)) return '62' + s;
            return s;
        };
        
        const generatePhoneVariants = (input) => {
            const raw = String(input || '');
            const norm = normalizePhone(raw);
            const local = norm.startsWith('62') ? '0' + norm.slice(2) : raw;
            const plus = norm.startsWith('62') ? '+62' + norm.slice(2) : raw;
            const shortLocal = local.startsWith('0') ? local.slice(1) : local;
            return Array.from(new Set([raw, norm, local, plus, shortLocal].filter(Boolean)));
        };
        
        const variants = generatePhoneVariants(phone);
        
        // Try each variant
        let found = false;
        let currentIndex = 0;
        
        const tryNext = () => {
            if (currentIndex >= variants.length) {
                resolve(null);
                return;
            }
            
            const variant = variants[currentIndex];
            const sql = `SELECT m.*, mp.name as package_name, mp.speed as package_speed, mp.price as package_price 
                         FROM members m 
                         LEFT JOIN member_packages mp ON m.package_id = mp.id 
                         WHERE m.phone = ?`;
            
            this.db.get(sql, [variant], (err, row) => {
                if (err) {
                    reject(err);
                } else if (row) {
                    resolve(row);
                } else {
                    currentIndex++;
                    tryNext();
                }
            });
        };
        
        tryNext();
    });
};

billingManager.getMemberByHotspotUsername = function(hotspotUsername) {
    return new Promise((resolve, reject) => {
        const sql = `SELECT m.*, mp.name as package_name, mp.speed as package_speed, mp.price as package_price 
                     FROM members m 
                     LEFT JOIN member_packages mp ON m.package_id = mp.id 
                     WHERE m.hotspot_username = ?`;
        
        this.db.get(sql, [hotspotUsername], (err, row) => {
            if (err) {
                reject(err);
            } else {
                resolve(row || null);
            }
        });
    });
};

billingManager.updateMember = function(id, memberData) {
    return new Promise((resolve, reject) => {
        const { 
            name, username, phone, hotspot_username, email, address, area,
            package_id, hotspot_profile, status, server_hotspot,
            auto_suspension, billing_day, latitude, longitude,
            ktp_photo_path, house_photo_path
        } = memberData;
        
        const sql = `UPDATE members SET 
            name = ?, username = ?, phone = ?, hotspot_username = ?, email = ?, address = ?, area = ?,
            package_id = ?, hotspot_profile = ?, status = ?, server_hotspot = ?,
            auto_suspension = ?, billing_day = ?, latitude = ?, longitude = ?,
            ktp_photo_path = ?, house_photo_path = ?
            WHERE id = ?`;
        
        this.db.run(sql, [
            name, 
            username, 
            phone, 
            hotspot_username, 
            email || null, 
            address || null, 
            area || null,
            package_id, 
            hotspot_profile || null, 
            status,
            server_hotspot || null,
            auto_suspension !== undefined ? auto_suspension : 1,
            billing_day ? parseInt(billing_day) : 15,
            latitude !== undefined ? parseFloat(latitude) : null,
            longitude !== undefined ? parseFloat(longitude) : null,
            ktp_photo_path || null,
            house_photo_path || null,
            id
        ], function(err) {
            if (err) {
                reject(err);
            } else {
                resolve({ id, ...memberData });
            }
        });
    });
};

billingManager.updateMemberByPhone = function(phone, memberData) {
    return new Promise((resolve, reject) => {
        const { 
            name, username, hotspot_username, email, address, area,
            package_id, hotspot_profile, status, server_hotspot,
            auto_suspension, billing_day, latitude, longitude 
        } = memberData;
        
        const sql = `UPDATE members SET 
            name = ?, username = ?, hotspot_username = ?, email = ?, address = ?, area = ?,
            package_id = ?, hotspot_profile = ?, status = ?, server_hotspot = ?,
            auto_suspension = ?, billing_day = ?, latitude = ?, longitude = ?
            WHERE phone = ?`;
        
        this.db.run(sql, [
            name, 
            username, 
            hotspot_username, 
            email || null, 
            address || null, 
            area || null,
            package_id, 
            hotspot_profile || null, 
            status,
            server_hotspot || null,
            auto_suspension !== undefined ? auto_suspension : 1,
            billing_day ? parseInt(billing_day) : 15,
            latitude !== undefined ? parseFloat(latitude) : null,
            longitude !== undefined ? parseFloat(longitude) : null,
            phone
        ], function(err) {
            if (err) {
                reject(err);
            } else {
                resolve({ phone, ...memberData });
            }
        });
    });
};

billingManager.deleteMember = function(id) {
    return new Promise((resolve, reject) => {
        const sql = `UPDATE members SET status = 'inactive' WHERE id = ?`;
        
        this.db.run(sql, [id], function(err) {
            if (err) {
                reject(err);
            } else {
                resolve({ id, deleted: true });
            }
        });
    });
};

/** Broadcast teks admin ke portal pelanggan (tabel customer_portal_broadcasts). */
billingManager.getPortalBroadcasts = function (limit = 10) {
    const lim = Math.min(50, Math.max(1, parseInt(limit, 10) || 10));
    return new Promise((resolve, reject) => {
        const sql = `
            SELECT id, title, body, created_at
            FROM customer_portal_broadcasts
            WHERE is_active = 1
            ORDER BY datetime(created_at) DESC
            LIMIT ?
        `;
        this.db.all(sql, [lim], (err, rows) => {
            if (err) {
                if (String(err.message || '').includes('no such table')) {
                    return resolve([]);
                }
                return reject(err);
            }
            resolve(rows || []);
        });
    });
};

/** Sisip pengumuman portal (admin / skrip). */
billingManager.insertPortalBroadcast = function (title, body) {
    const t = String(title || '').trim();
    const b = String(body || '').trim();
    if (!t || !b) {
        return Promise.reject(new Error('title dan body wajib'));
    }
    return new Promise((resolve, reject) => {
        this.db.run(
            'INSERT INTO customer_portal_broadcasts (title, body) VALUES (?, ?)',
            [t, b],
            function (err) {
                if (err) return reject(err);
                resolve({ id: this.lastID });
            }
        );
    });
};

/** Permintaan ubah paket dari portal pelanggan → admin dashboard. */
billingManager.insertPortalPackageRequest = function (row) {
    const cid = parseInt(row.customer_id, 10);
    if (!Number.isFinite(cid) || cid <= 0) {
        return Promise.reject(new Error('customer_id tidak valid'));
    }
    const targetName = String(row.target_package_name || '').trim();
    if (!targetName) {
        return Promise.reject(new Error('target paket wajib'));
    }
    const sql = `INSERT INTO customer_portal_package_requests (
        customer_id, customer_username, customer_name, customer_phone,
        current_package_name, current_speed,
        target_package_name, target_speed, target_price_rupiah, note, status
    ) VALUES (?,?,?,?,?,?,?,?,?,?, 'pending')`;
    const params = [
        cid,
        String(row.customer_username || '').trim() || null,
        String(row.customer_name || '').trim() || null,
        String(row.customer_phone || '').trim() || null,
        String(row.current_package_name || '').trim() || null,
        String(row.current_speed || '').trim() || null,
        targetName,
        String(row.target_speed || '').trim() || null,
        row.target_price_rupiah != null && row.target_price_rupiah !== ''
            ? parseInt(row.target_price_rupiah, 10)
            : null,
        String(row.note || '').trim() || null,
    ];
    return new Promise((resolve, reject) => {
        this.db.run(sql, params, function (err) {
            if (err) return reject(err);
            try {
                require('./adminNotificationBus').pingAdminNotifications('PKGREQ');
            } catch (_) {}
            resolve({ id: this.lastID });
        });
    });
};

billingManager.listPortalPackageRequestsPending = function (limit = 20, tenantId = null) {
    const _tId = tenantId != null ? tenantId : (hasTenantContext() ? getTenantId() : null);
    const lim = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    return new Promise((resolve, reject) => {
        const tenantJoin = _tId != null ? ' INNER JOIN customers c ON c.id = r.customer_id AND c.tenant_id = ?' : '';
        const sql = `
            SELECT r.*, datetime(r.created_at) as created_at_sort
            FROM customer_portal_package_requests r${tenantJoin}
            WHERE COALESCE(r.status, 'pending') = 'pending'
            ORDER BY datetime(r.created_at) DESC
            LIMIT ?
        `;
        const params = _tId != null ? [_tId, lim] : [lim];
        this.db.all(sql, params, (err, rows) => {
            if (err) {
                if (String(err.message || '').includes('no such table')) {
                    return resolve([]);
                }
                return reject(err);
            }
            resolve(rows || []);
        });
    });
};

/** Jumlah baris permintaan ubah paket portal yang masih pending (setelah reconcile di route lain). */
billingManager.countPortalPackageRequestsPending = function (tenantId = null) {
    const _tId = tenantId != null ? tenantId : (hasTenantContext() ? getTenantId() : null);
    return new Promise((resolve, reject) => {
        const tenantJoin = _tId != null ? ' INNER JOIN customers c ON c.id = r.customer_id AND c.tenant_id = ?' : '';
        const sql = `SELECT COUNT(*) AS n FROM customer_portal_package_requests r${tenantJoin} WHERE COALESCE(r.status, 'pending') = 'pending'`;
        const params = _tId != null ? [_tId] : [];
        this.db.get(
            sql,
            params,
            (err, row) => {
                if (err) {
                    if (String(err.message || '').includes('no such table')) return resolve(0);
                    return reject(err);
                }
                resolve(Number(row && row.n) || 0);
            }
        );
    });
};

/** Tandai permintaan ubah paket selesai jika paket pelanggan sudah sesuai target (nama atau kecepatan). */
billingManager.reconcilePortalPackageRequestsFulfilled = async function (tenantId = null) {
    const _tId = tenantId != null ? tenantId : (hasTenantContext() ? getTenantId() : null);
    const normName = (s) =>
        String(s || '')
            .toLowerCase()
            .replace(/\s+/g, ' ')
            .trim();
    const speedMbpsNum = (s) => {
        const m = String(s || '').match(/(\d+)\s*(?:mb|mbps|mega)/i);
        return m ? parseInt(m[1], 10) : null;
    };

    const rows = await new Promise((resolve, reject) => {
        const tenantJoin = _tId != null ? ' INNER JOIN customers c ON c.id = r.customer_id AND c.tenant_id = ?' : '';
        const sql = `SELECT r.id, r.customer_id, r.target_package_name, r.target_speed
             FROM customer_portal_package_requests r${tenantJoin}
             WHERE COALESCE(r.status, 'pending') = 'pending'`;
        const params = _tId != null ? [_tId] : [];
        this.db.all(
            sql,
            params,
            (err, r) => {
                if (err) {
                    if (String(err.message || '').includes('no such table')) return resolve([]);
                    return reject(err);
                }
                resolve(r || []);
            }
        );
    });

    let closed = 0;
    for (const row of rows) {
        try {
            const cust = await billingManager.getCustomerById(row.customer_id);
            if (!cust) continue;
            let curName = String(cust.package_name || '').trim();
            let curSpeed = String(cust.package_speed || '').trim();
            if (cust.package_id) {
                try {
                    const pkg = await billingManager.getPackageById(cust.package_id);
                    if (pkg) {
                        if (pkg.name) curName = String(pkg.name).trim();
                        if (pkg.speed) curSpeed = String(pkg.speed).trim();
                    }
                } catch (_) {
                    /* ignore */
                }
            }
            const nameMatch = normName(curName) === normName(row.target_package_name);
            const tn = speedMbpsNum(row.target_speed);
            const cn = speedMbpsNum(curSpeed);
            const speedMatch =
                tn != null && cn != null && tn === cn && tn > 0;

            if (nameMatch || speedMatch) {
                await new Promise((resolve, reject) => {
                    this.db.run(
                        `UPDATE customer_portal_package_requests SET status = 'fulfilled' WHERE id = ?`,
                        [row.id],
                        (e) => (e ? reject(e) : resolve())
                    );
                });
                closed += 1;
            }
        } catch (_) {
            /* baris berikutnya */
        }
    }
    return closed;
};

/**
 * Badge sidebar menu Keuangan:
 * - remittance: jumlah kolektor yang masih punya sisa belum setor (bulan berjalan)
 * - payments: notifikasi kolektor belum dibaca (ISOLIR / INVOICE_PAID)
 */
billingManager.getFinanceSidebarBadgeCounts = async function (tenantId = null) {
    const _tId = tenantId != null ? tenantId : (hasTenantContext() ? getTenantId() : null);
    const now = new Date();
    const month = String(now.getMonth() + 1);
    const year = String(now.getFullYear());

    const countPaymentNotifs = () =>
        new Promise((resolve) => {
            const tColl = _tId != null ? ' AND col.tenant_id = ?' : '';
            const params = _tId != null ? [_tId] : [];
            this.db.get(
                `SELECT COUNT(*) AS n FROM (
                    SELECT n.kind, n.ref_id
                    FROM collector_field_notifications n
                    INNER JOIN collectors col ON col.id = n.collector_id
                    WHERE n.read_at IS NULL
                      AND UPPER(TRIM(COALESCE(n.kind,''))) IN ('ISOLIR','INVOICE_PAID')${tColl}
                    GROUP BY UPPER(TRIM(n.kind)), n.ref_id
                 )`,
                params,
                (err, row) => {
                    if (err) {
                        if (String(err.message || '').includes('no such table')) return resolve(0);
                        return resolve(0);
                    }
                    resolve(Number(row && row.n) || 0);
                }
            );
        });

    let remittance = 0;
    try {
        const rows = await this.getCollectorsWithPendingAmounts(month, year, {
            tenantId: _tId != null ? Number(_tId) : null
        });
        remittance = (rows || []).filter((c) => Number(c.pending_amount) > 0).length;
    } catch (_) {
        remittance = 0;
    }

    const payments = await countPaymentNotifs();
    return {
        remittance,
        payments,
        total: remittance + payments
    };
};

/** Jumlah badge pusat notifikasi admin: teknisi (belum dibaca) + kolektor (isolir/lunas saja) + portal (paket + laporan gangguan: telepon cocok atau customer_id). */
billingManager.getAdminNotificationBadgeCount = function (tenantId = null) {
    const _tId = tenantId != null ? tenantId : (hasTenantContext() ? getTenantId() : null);
    const countOne = (sql, params = []) =>
        new Promise((resolve) => {
            this.db.get(sql, params, (err, row) => {
                if (err) {
                    if (String(err.message || '').includes('no such table')) return resolve(0);
                    return resolve(0);
                }
                if (!row) return resolve(0);
                resolve(Number(row.n) || 0);
            });
        });
    const troubleJoinPhoneMatch =
        `REPLACE(REPLACE(REPLACE(TRIM(COALESCE(c.phone,'')),' ',''),'-',''),'+','') = REPLACE(REPLACE(REPLACE(TRIM(COALESCE(tr.phone,'')),' ',''),'-',''),'+','')`;
    const troubleCustomerJoin = `(
               (LENGTH(TRIM(COALESCE(c.phone,''))) > 5 AND ${troubleJoinPhoneMatch})
               OR (COALESCE(tr.customer_id, 0) > 0 AND CAST(tr.customer_id AS INTEGER) = CAST(c.id AS INTEGER))
             )`;
    const tTech = _tId != null ? ' AND t.tenant_id = ?' : '';
    const tColl = _tId != null ? ' AND col.tenant_id = ?' : '';
    const tPortal = _tId != null ? ' AND c.tenant_id = ?' : '';
    const tTrouble = _tId != null ? ' AND c.tenant_id = ?' : '';
    const p = _tId != null ? [_tId] : [];
    return Promise.all([
        countOne(
            `SELECT COUNT(*) AS n FROM technician_field_notifications n
             INNER JOIN technicians t ON t.id = n.technician_id
             WHERE n.read_at IS NULL${tTech}`,
            p
        ),
        countOne(
            `SELECT COUNT(*) AS n FROM (
                SELECT n.kind, n.ref_id
                FROM collector_field_notifications n
                INNER JOIN collectors col ON col.id = n.collector_id
                WHERE n.read_at IS NULL
                  AND UPPER(TRIM(COALESCE(n.kind,''))) IN ('ISOLIR','INVOICE_PAID')${tColl}
                GROUP BY UPPER(TRIM(n.kind)), n.ref_id
             )`,
            p
        ),
        countOne(
            `SELECT COUNT(*) AS n FROM customer_portal_package_requests r
             INNER JOIN customers c ON c.id = r.customer_id
             WHERE COALESCE(r.status, 'pending') = 'pending'${tPortal}`,
            p
        ),
        countOne(
            `SELECT COUNT(*) AS n FROM trouble_reports tr
             INNER JOIN customers c ON ${troubleCustomerJoin}
             WHERE LOWER(COALESCE(tr.status,'')) IN ('open','in_progress')${tTrouble}`,
            p
        ),
    ]).then((parts) => parts.reduce((a, b) => a + b, 0));
};

/**
 * Pulse ringan untuk badge realtime (tanpa reconcile / tanpa feed).
 * `stamp` berubah setiap ada notifikasi baru — dipakai klien untuk bunyi + update count.
 */
billingManager.getAdminNotificationPulse = function (tenantId = null) {
    const _tId = tenantId != null ? tenantId : (hasTenantContext() ? getTenantId() : null);
    const one = (sql, params = []) =>
        new Promise((resolve) => {
            this.db.get(sql, params, (err, row) => {
                if (err || !row) return resolve({ n: 0, mx: '', mid: 0 });
                resolve({
                    n: Number(row.n) || 0,
                    mx: row.mx ? String(row.mx) : '',
                    mid: Number(row.mid) || 0
                });
            });
        });
    const troubleJoinPhoneMatch =
        `REPLACE(REPLACE(REPLACE(TRIM(COALESCE(c.phone,'')),' ',''),'-',''),'+','') = REPLACE(REPLACE(REPLACE(TRIM(COALESCE(tr.phone,'')),' ',''),'-',''),'+','')`;
    const troubleCustomerJoin = `(
               (LENGTH(TRIM(COALESCE(c.phone,''))) > 5 AND ${troubleJoinPhoneMatch})
               OR (COALESCE(tr.customer_id, 0) > 0 AND CAST(tr.customer_id AS INTEGER) = CAST(c.id AS INTEGER))
             )`;
    const tTech = _tId != null ? ' AND t.tenant_id = ?' : '';
    const tColl = _tId != null ? ' AND col.tenant_id = ?' : '';
    const tPortal = _tId != null ? ' AND c.tenant_id = ?' : '';
    const tTrouble = _tId != null ? ' AND c.tenant_id = ?' : '';
    const p = _tId != null ? [_tId] : [];
    return Promise.all([
        one(
            `SELECT COUNT(*) AS n, MAX(n.created_at) AS mx, MAX(n.id) AS mid
             FROM technician_field_notifications n
             INNER JOIN technicians t ON t.id = n.technician_id
             WHERE n.read_at IS NULL${tTech}`,
            p
        ),
        one(
            `SELECT COUNT(*) AS n, MAX(created_at) AS mx, MAX(id) AS mid FROM (
                SELECT n.id, n.created_at
                FROM collector_field_notifications n
                INNER JOIN collectors col ON col.id = n.collector_id
                WHERE n.read_at IS NULL
                  AND UPPER(TRIM(COALESCE(n.kind,''))) IN ('ISOLIR','INVOICE_PAID')${tColl}
                GROUP BY UPPER(TRIM(n.kind)), n.ref_id
             )`,
            p
        ),
        one(
            `SELECT COUNT(*) AS n, MAX(r.created_at) AS mx, MAX(r.id) AS mid
             FROM customer_portal_package_requests r
             INNER JOIN customers c ON c.id = r.customer_id
             WHERE COALESCE(r.status, 'pending') = 'pending'${tPortal}`,
            p
        ),
        one(
            `SELECT COUNT(*) AS n, MAX(COALESCE(tr.updated_at, tr.created_at)) AS mx, MAX(tr.rowid) AS mid
             FROM trouble_reports tr
             INNER JOIN customers c ON ${troubleCustomerJoin}
             WHERE LOWER(COALESCE(tr.status,'')) IN ('open','in_progress')${tTrouble}`,
            p
        ),
    ]).then((parts) => {
        const badge = parts.reduce((a, b) => a + (Number(b.n) || 0), 0);
        const stamp = parts.map((x) => `${x.n}:${x.mx}:${x.mid}`).join('|');
        return { badge, stamp };
    });
};

/**
 * Feed notifikasi terpusat admin (disaring): pekerjaan teknisi; pelanggan lunas & isolir (kolektor);
 * permintaan paket + laporan gangguan (nomor telepon cocok **atau** `trouble_reports.customer_id` = pelanggan).
 */
billingManager.getAdminUnifiedNotificationFeed = function (limit = 40, tenantId = null) {
    const _tId = tenantId != null ? tenantId : (hasTenantContext() ? getTenantId() : null);
    const lim = Math.min(200, Math.max(10, parseInt(limit, 10) || 40));
    const chunk = Math.max(15, Math.ceil(lim * 0.28));
    const db = this.db;
    const troubleJoinPhoneMatch =
        `REPLACE(REPLACE(REPLACE(TRIM(COALESCE(c.phone,'')),' ',''),'-',''),'+','') = REPLACE(REPLACE(REPLACE(TRIM(COALESCE(tr.phone,'')),' ',''),'-',''),'+','')`;
    const troubleCustomerJoin = `(
               (LENGTH(TRIM(COALESCE(c.phone,''))) > 5 AND ${troubleJoinPhoneMatch})
               OR (COALESCE(tr.customer_id, 0) > 0 AND CAST(tr.customer_id AS INTEGER) = CAST(c.id AS INTEGER))
             )`;
    const tTech = _tId != null ? ' AND t.tenant_id = ?' : '';
    const tCollUniq = _tId != null ? ' AND col2.tenant_id = ?' : '';
    const tPortal = _tId != null ? ' AND cust.tenant_id = ?' : '';
    const tTrouble = _tId != null ? ' AND c.tenant_id = ?' : '';
    const pTech = _tId != null ? [_tId, chunk] : [chunk];
    const pColl = _tId != null ? [_tId, chunk] : [chunk];
    const pPortal = _tId != null ? [_tId, chunk] : [chunk];
    const pTrouble = _tId != null ? [_tId, chunk] : [chunk];

    const safeAll = (sql, params) =>
        new Promise((res, rej) => {
            db.all(sql, params, (e, rows) => {
                if (e) {
                    if (String(e.message || '').includes('no such table')) return res([]);
                    return rej(e);
                }
                res(rows || []);
            });
        });

    return Promise.all([
        safeAll(
            `
            SELECT 'technician' AS source, n.id AS item_id, n.title, n.body, n.created_at, n.read_at,
                   n.kind, n.ref_id, n.technician_id AS actor_id,
                   COALESCE(t.name, '') AS actor_name, '' AS customer_phone,
                   NULL AS portal_username, NULL AS cur_pkg, NULL AS cur_spd, NULL AS tgt_pkg, NULL AS tgt_spd,
                   NULL AS tgt_price, NULL AS portal_note, NULL AS tr_location, NULL AS tr_desc_full, NULL AS tr_status,
                   NULL AS tr_category, NULL AS tr_created
            FROM technician_field_notifications n
            LEFT JOIN technicians t ON t.id = n.technician_id
            WHERE n.read_at IS NULL${tTech}
            ORDER BY datetime(n.created_at) DESC
            LIMIT ?`,
            pTech
        ),
        safeAll(
            `
            SELECT 'collector' AS source, n.id AS item_id, n.title, n.body, n.created_at, n.read_at,
                   n.kind, n.ref_id, n.collector_id AS actor_id,
                   CASE
                     WHEN UPPER(TRIM(COALESCE(n.kind,''))) = 'INVOICE_PAID' THEN
                       CASE
                         WHEN pay.collector_id IS NOT NULL AND TRIM(COALESCE(pay_col.name, '')) != '' THEN pay_col.name
                         WHEN LOWER(TRIM(COALESCE(pay.payment_method, inv.payment_method, ''))) LIKE '%online%'
                           OR LOWER(TRIM(COALESCE(pay.payment_method, inv.payment_method, ''))) IN ('duitku','tripay','qris','manual_admin','midtrans','xendit','gateway')
                           OR (pay.id IS NOT NULL AND pay.collector_id IS NULL)
                           THEN 'Admin kantor'
                         ELSE COALESCE(c.name, '')
                       END
                     ELSE COALESCE(c.name, '')
                   END AS actor_name,
                   '' AS customer_phone,
                   NULL AS portal_username, NULL AS cur_pkg, NULL AS cur_spd, NULL AS tgt_pkg, NULL AS tgt_spd,
                   NULL AS tgt_price, NULL AS portal_note, NULL AS tr_location, NULL AS tr_desc_full, NULL AS tr_status,
                   NULL AS tr_category, NULL AS tr_created
            FROM collector_field_notifications n
            INNER JOIN (
                SELECT MIN(n2.id) AS id
                FROM collector_field_notifications n2
                INNER JOIN collectors col2 ON col2.id = n2.collector_id
                WHERE n2.read_at IS NULL
                  AND UPPER(TRIM(COALESCE(n2.kind,''))) IN ('ISOLIR','INVOICE_PAID')
                  ${tCollUniq}
                GROUP BY UPPER(TRIM(n2.kind)), n2.ref_id
            ) uniq ON uniq.id = n.id
            LEFT JOIN collectors c ON c.id = n.collector_id
            LEFT JOIN invoices inv
              ON UPPER(TRIM(COALESCE(n.kind,''))) = 'INVOICE_PAID'
             AND n.ref_id = ('PAID-' || CAST(inv.id AS TEXT))
            LEFT JOIN payments pay ON pay.id = (
                SELECT p2.id FROM payments p2
                WHERE p2.invoice_id = inv.id
                ORDER BY datetime(p2.payment_date) DESC, p2.id DESC
                LIMIT 1
            )
            LEFT JOIN collectors pay_col ON pay_col.id = pay.collector_id
            WHERE n.read_at IS NULL
              AND UPPER(TRIM(COALESCE(n.kind,''))) IN ('ISOLIR','INVOICE_PAID')
            ORDER BY datetime(n.created_at) DESC
            LIMIT ?`,
            pColl
        ),
        safeAll(
            `
            SELECT 'portal' AS source, r.id AS item_id,
                   'Permintaan ubah paket' AS title,
                   (COALESCE(r.customer_name,'') || ' → ' || COALESCE(r.target_package_name,'')) AS body,
                   r.created_at, NULL AS read_at,
                   'PKGREQ' AS kind, CAST(r.id AS TEXT) AS ref_id, r.customer_id AS actor_id,
                   COALESCE(r.customer_name,'') AS actor_name, COALESCE(r.customer_phone,'') AS customer_phone,
                   r.customer_username AS portal_username,
                   r.current_package_name AS cur_pkg, r.current_speed AS cur_spd,
                   r.target_package_name AS tgt_pkg, r.target_speed AS tgt_spd,
                   r.target_price_rupiah AS tgt_price, r.note AS portal_note,
                   NULL AS tr_location, NULL AS tr_desc_full, NULL AS tr_status, NULL AS tr_category, NULL AS tr_created
            FROM customer_portal_package_requests r
            INNER JOIN customers cust ON cust.id = r.customer_id
            WHERE COALESCE(r.status, 'pending') = 'pending'${tPortal}
            ORDER BY datetime(r.created_at) DESC
            LIMIT ?`,
            pPortal
        ),
        safeAll(
            `
            SELECT 'portal_report' AS source, tr.id AS item_id,
                   ('Laporan gangguan · ' || COALESCE(tr.status,'')) AS title,
                   (COALESCE(tr.category,'') ||
                    CASE WHEN COALESCE(TRIM(tr.description),'') != '' THEN ': ' || SUBSTR(TRIM(tr.description), 1, 220) ELSE '' END) AS body,
                   COALESCE(tr.updated_at, tr.created_at) AS created_at, NULL AS read_at,
                   'TROUBLE' AS kind, CAST(tr.id AS TEXT) AS ref_id, c.id AS actor_id,
                   COALESCE(tr.name, c.name, '') AS actor_name, COALESCE(tr.phone, c.phone, '') AS customer_phone,
                   NULL AS portal_username, NULL AS cur_pkg, NULL AS cur_spd, NULL AS tgt_pkg, NULL AS tgt_spd,
                   NULL AS tgt_price, NULL AS portal_note,
                   tr.location AS tr_location, tr.description AS tr_desc_full, tr.status AS tr_status,
                   tr.category AS tr_category, tr.created_at AS tr_created
            FROM trouble_reports tr
            INNER JOIN customers c ON ${troubleCustomerJoin}
            WHERE LOWER(COALESCE(tr.status,'')) IN ('open','in_progress')${tTrouble}
            ORDER BY datetime(COALESCE(tr.updated_at, tr.created_at)) DESC
            LIMIT ?`,
            pTrouble
        ),
    ])
        .then(([techRows, colRows, portalRows, troubleRows]) => {
            const rows = [...techRows, ...colRows, ...portalRows, ...troubleRows];
            rows.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

            const hrefFor = (row) => {
                if (row.source === 'portal') {
                    if (row.customer_phone) {
                        return `/admin/billing/customers?editPhone=${encodeURIComponent(row.customer_phone)}`;
                    }
                    return '/admin/billing/customers';
                }
                if (row.source === 'portal_report') {
                    return `/admin/trouble/detail/${encodeURIComponent(row.item_id)}`;
                }
                if (row.source === 'collector') {
                    const k = String(row.kind || '').toUpperCase();
                    if (k === 'INVOICE_PAID') return '/admin/billing/invoice-list';
                    if (k === 'ISOLIR') return '/admin/billing/service-suspension';
                    return '/admin/billing/collector-remittance';
                }
                const k = String(row.kind || '').toUpperCase();
                if (k === 'INSTALL') return '/admin/installations';
                if (k === 'LEAVE') return '/admin/employees/leave-requests';
                if (k === 'OVERTIME') return '/admin/employees/overtime-requests';
                if (k === 'TR' && row.ref_id) return `/admin/trouble/detail/${encodeURIComponent(row.ref_id)}`;
                return '/admin/trouble';
            };

            const actorLabel = (row) => {
                if (row.source === 'portal') return 'Pelanggan · permintaan paket';
                if (row.source === 'portal_report') return 'Pelanggan · laporan gangguan';
                if (row.source === 'collector') {
                    const k = String(row.kind || '').toUpperCase();
                    if (k === 'INVOICE_PAID') return row.actor_name ? `Lunas (kolektor: ${row.actor_name})` : 'Pelanggan lunas';
                    if (k === 'ISOLIR') return row.actor_name ? `Isolir sistem · ${row.actor_name}` : 'Isolir sistem';
                    return row.actor_name ? `Kolektor: ${row.actor_name}` : `Kolektor #${row.actor_id}`;
                }
                return row.actor_name ? `Teknisi: ${row.actor_name}` : `Teknisi #${row.actor_id}`;
            };

            const items = rows.slice(0, lim).map((row) => {
                const base = {
                    source: row.source,
                    id: row.item_id,
                    title: row.title,
                    body: row.body || '',
                    created_at: row.created_at,
                    actor_label: actorLabel(row),
                    href: hrefFor(row),
                    kind: row.kind,
                    ref_id: row.ref_id,
                    actor_id: row.actor_id,
                    actor_name: row.actor_name,
                    customer_phone: row.customer_phone,
                };
                if (row.source === 'portal') {
                    base.detail = {
                        type: 'portal_package',
                        customer_username: row.portal_username,
                        current_package_name: row.cur_pkg,
                        current_speed: row.cur_spd,
                        target_package_name: row.tgt_pkg,
                        target_speed: row.tgt_spd,
                        target_price_rupiah: row.tgt_price,
                        note: row.portal_note,
                    };
                } else if (row.source === 'portal_report') {
                    base.detail = {
                        type: 'portal_trouble',
                        status: row.tr_status,
                        category: row.tr_category,
                        location: row.tr_location,
                        description: row.tr_desc_full,
                        report_created_at: row.tr_created,
                    };
                } else {
                    base.detail = { type: row.source === 'collector' ? 'collector' : 'technician', kind: row.kind, ref_id: row.ref_id };
                }
                return base;
            });
            return { items };
        })
        .catch((err) => Promise.reject(err));
};

/**
 * Kosongkan pusat notifikasi admin: tandai semua notifikasi teknisi & kolektor sudah dibaca,
 * dan tiadakan permintaan ubah paket portal yang masih pending (status dismissed).
 * Laporan gangguan (tiket) tidak diubah — tetap di menu gangguan.
 */
billingManager.clearAdminUiNotifications = function (opts = {}) {
    const dismissPortal = opts.dismissPortalRequests !== false;
    const runUpdate = (sql) =>
        new Promise((resolve, reject) => {
            this.db.run(sql, [], function (err) {
                if (err) {
                    if (String(err.message || '').includes('no such table')) return resolve(0);
                    return reject(err);
                }
                resolve(Number(this.changes) || 0);
            });
        });
    const seq = dismissPortal
        ? Promise.resolve()
            .then(() => runUpdate(`UPDATE technician_field_notifications SET read_at = datetime('now','localtime') WHERE read_at IS NULL`))
            .then((t) =>
                runUpdate(`UPDATE collector_field_notifications SET read_at = datetime('now','localtime') WHERE read_at IS NULL`).then(
                    (c) => ({ t, c })
                )
            )
            .then(({ t, c }) =>
                runUpdate(
                    `UPDATE customer_portal_package_requests SET status = 'dismissed' WHERE COALESCE(status,'pending') = 'pending'`
                ).then((p) => ({ technician_cleared: t, collector_cleared: c, portal_dismissed: p }))
            )
        : Promise.resolve()
            .then(() => runUpdate(`UPDATE technician_field_notifications SET read_at = datetime('now','localtime') WHERE read_at IS NULL`))
            .then((t) =>
                runUpdate(`UPDATE collector_field_notifications SET read_at = datetime('now','localtime') WHERE read_at IS NULL`).then((c) => ({
                    technician_cleared: t,
                    collector_cleared: c,
                    portal_dismissed: 0,
                }))
            );
    return seq;
};

module.exports = billingManager; 