// ==========================================
// CRITICAL: Set TZ sebelum SEMUA require() lain
// Node.js membaca TZ SEKALI saat V8 engine start.
// Jika di-set terlambat, semua new Date() akan pakai UTC.
// Harus berada di baris PERTAMA untuk efek penuh.
// ==========================================
process.env.TZ = 'Asia/Jakarta';
require('dotenv').config({ path: require('path').join(__dirname, '.env') });

// ==========================================
// PM2-ONLY GUARD
// App web + cron HANYA boleh dijalankan via PM2 (ecosystem.config.cjs).
// `node app.js` / `nohup` membuat cron ganda → tagihan dobel/kacau.
// Bypass lokal: ALLOW_DIRECT_NODE=1
// ==========================================
(() => {
    if (process.env.ALLOW_DIRECT_NODE === '1') {
        console.warn('[PM2-GUARD] ALLOW_DIRECT_NODE=1 — start langsung diizinkan (hanya untuk debug)');
        return;
    }
    const viaPm2 =
        process.env.RUN_VIA_PM2 === '1' ||
        process.env.PM2_HOME != null ||
        process.env.pm_id != null ||
        process.env.NODE_APP_INSTANCE != null;
    if (!viaPm2) {
        console.error('\n[PM2-GUARD] ❌ Aplikasi hanya boleh dijalankan via PM2.');
        console.error('[PM2-GUARD] Jangan pakai: node app.js / nohup node app.js');
        console.error('[PM2-GUARD] Gunakan:');
        console.error('  cd /root/Saas-Kalimasada_Inti_Sarana');
        console.error('  pm2 start ecosystem.config.cjs --only billing-kalimasada --update-env');
        console.error('  # atau: pm2 restart billing-kalimasada --update-env');
        console.error('[PM2-GUARD] Debug lokal saja: ALLOW_DIRECT_NODE=1 node app.js\n');
        process.exit(1);
    }
})();

// ==========================================
// GLOBAL CRASH GUARD — harus dipasang sedini mungkin
// Mencegah crash dari error non-fatal di module eksternal
// (WhatsApp, Mikrotik, DB connection, dll)
// ==========================================
process.on('uncaughtException', (err, origin) => {
    // Daftar error yang BOLEH diabaikan (non-fatal)
    const ignorable = [
        'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
        'ERR_STREAM_DESTROYED', 'ERR_SOCKET_CLOSED',
        'Connection closing', 'Connection already closing',
        'RosException', 'SocketTimeout',
    ];
    const isIgnorable = ignorable.some(k =>
        err.message?.includes(k) || err.code === k || err.name?.includes(k)
    );

    if (isIgnorable) {
        console.warn(`[CRASH-GUARD] Non-fatal uncaughtException (diabaikan): ${err.message}`);
    } else {
        console.error(`[CRASH-GUARD] ❌ uncaughtException dari ${origin}:`, err.stack || err);
        // Hanya exit untuk SyntaxError (program tidak bisa jalan)
        // Semua error lain: LOG saja, jangan exit — server tetap berjalan
        if (err.name === 'SyntaxError') {
            process.exit(1);
        }
    }
});

process.on('unhandledRejection', (reason, promise) => {
    const msg = reason?.message || String(reason);
    const ignorable = [
        'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
        'Connection closing', 'Connection already closing',
        'RosException', 'SocketTimeout', 'read ECONNRESET',
        'write EPIPE', 'socket hang up',
        // Baileys/WhatsApp noise — jangan spam CRASH-GUARD
        'bad-request', 'rate-overlimit', 'Connection Closed',
        'Timed Out', 'restart required', 'Stream Errored',
    ];
    const isIgnorable = ignorable.some(k => msg.includes(k));

    if (isIgnorable) {
        console.warn(`[CRASH-GUARD] Non-fatal unhandledRejection (diabaikan): ${msg}`);
    } else {
        console.error(`[CRASH-GUARD] ⚠️  unhandledRejection:`, reason);
        // TIDAK memanggil process.exit() — server tetap berjalan
    }
});

// ==========================================
// PROCESS OWNERSHIP GUARD
// Cegah proses campuran root/non-root untuk app yang sama.
// ==========================================
(() => {
    try {
        // Hanya Linux: `ps` tidak ada di Windows; guard ini untuk konflik owner proses.
        if (process.platform !== 'linux') {
            return;
        }
        const { execSync } = require('child_process');
        const os = require('os');
        const appPath = require('path').resolve(__filename);
        const currentPid = process.pid;
        const currentUser = os.userInfo().username;

        const output = execSync('ps -eo pid,user,args', { encoding: 'utf8' });
        const lines = output.split('\n').slice(1).filter(Boolean);

        const conflicts = [];
        for (const line of lines) {
            const trimmed = line.trim();
            const match = trimmed.match(/^(\d+)\s+(\S+)\s+(.*)$/);
            if (!match) continue;
            const pid = Number(match[1]);
            const user = match[2];
            const args = match[3] || '';
            if (!pid || pid === currentPid) continue;

            // Deteksi proses node app.js yang sama, bukan node -e.
            const isNode = /\bnode\b/.test(args) || /\bnodemon\b/.test(args);
            if (!isNode) continue;
            if (!args.includes(appPath) && !args.includes('app.js')) continue;
            // Cocokkan path repo ini (hindari false positive app.js di folder lain)
            if (!args.includes('Saas-Kalimasada_Inti_Sarana') && !args.includes(appPath)) continue;
            if (/\s-e\s/.test(args)) continue;

            if (user !== currentUser) {
                conflicts.push({ pid, user, args, reason: 'owner' });
            } else {
                // Instance kedua (mis. pm2 name lain / sisa nohup) — tolak start
                conflicts.push({ pid, user, args, reason: 'duplicate-instance' });
            }
        }

        const ownerConflicts = conflicts.filter((c) => c.reason === 'owner');
        let dupConflicts = conflicts.filter((c) => c.reason === 'duplicate-instance');

        if (ownerConflicts.length > 0) {
            console.error('\n[OWNERSHIP-GUARD] ❌ Ditemukan proses app dengan owner berbeda.');
            console.error(`[OWNERSHIP-GUARD] Current user: ${currentUser}`);
            ownerConflicts.forEach((c) => {
                console.error(`[OWNERSHIP-GUARD] Conflict PID=${c.pid} user=${c.user}`);
            });
            console.error('[OWNERSHIP-GUARD] Jalankan aplikasi hanya dari satu jalur owner (root semua ATAU non-root semua).');
            process.exit(1);
        }

        // Saat pm2 restart, proses lama bisa masih hidup sebentar — tunggu lalu cek ulang
        if (dupConflicts.length > 0) {
            try {
                execSync('sleep 2');
                const output2 = execSync('ps -eo pid,user,args', { encoding: 'utf8' });
                const still = [];
                for (const line of output2.split('\n').slice(1).filter(Boolean)) {
                    const match = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
                    if (!match) continue;
                    const pid = Number(match[1]);
                    const user = match[2];
                    const args = match[3] || '';
                    if (!pid || pid === currentPid) continue;
                    if (user !== currentUser) continue;
                    const isNode = /\bnode\b/.test(args) || /\bnodemon\b/.test(args);
                    if (!isNode) continue;
                    if (!args.includes(appPath) && !args.includes('app.js')) continue;
                    if (!args.includes('Saas-Kalimasada_Inti_Sarana') && !args.includes(appPath)) continue;
                    if (/\s-e\s/.test(args)) continue;
                    still.push({ pid, user, args });
                }
                dupConflicts = still;
            } catch (_) {
                /* pakai daftar awal */
            }
        }

        if (dupConflicts.length > 0) {
            console.error('\n[INSTANCE-GUARD] ❌ Sudah ada proses app.js lain untuk billing ini.');
            dupConflicts.forEach((c) => {
                console.error(`[INSTANCE-GUARD] PID=${c.pid} user=${c.user}`);
                console.error(`[INSTANCE-GUARD]   ${String(c.args).slice(0, 160)}`);
            });
            console.error('[INSTANCE-GUARD] Matikan proses lain, lalu: pm2 restart billing-kalimasada --update-env');
            process.exit(1);
        }
    } catch (e) {
        console.warn('[OWNERSHIP-GUARD] Skip check:', e.message);
    }
})();

const express = require('express');
const compression = require('compression');
const path = require('path');
const axios = require('axios');
const logger = require('./config/logger');
console.log('🚀 [BOOTSTRAP] CVLMEDIA Application is starting...');
console.log(`🚀 [BOOTSTRAP] Current working directory: ${process.cwd()}`);
console.log(`🚀 [BOOTSTRAP] NODE_ENV: ${process.env.NODE_ENV}`);
console.log(`🚀 [BOOTSTRAP] PORT from ENV: ${process.env.PORT}`);
console.log(`⏰ [BOOTSTRAP] Timezone locked to: ${process.env.TZ} (WIB UTC+7)`);
const whatsapp = (() => {
  try {
    return require('./config/whatsapp');
  } catch (err) {
    console.error('[WHATSAPP] Disabled at startup:', err.message);
    return {
      connectToWhatsApp: async () => null,
      setSock: () => {}
    };
  }
})();
const { monitorPPPoEConnections } = require('./config/mikrotik');
const fs = require('fs');
const session = require('express-session');
const SQLiteStore = require('connect-sqlite3')(session);
const { getSetting } = require('./config/settingsManager');

// Konfirmasi timezone telah tersetel dengan benar
const { getServerTimezone } = require('./config/settingsManager');
logger.info(`⏰ Application timezone confirmed: ${process.env.TZ} (WIB - Waktu Indonesia Barat)`);

// Import invoice scheduler
const invoiceScheduler = require('./config/scheduler');
const oltSyncScheduler = require('./services/olt/OltSyncScheduler');

// Bersihkan backup database lama — sisakan 3 file terbaru
try {
    const { cleanupOldBillingBackups } = require('./utils/billingDbBackup');
    const backupCleanup = cleanupOldBillingBackups(3);
    if (backupCleanup.deletedCount > 0) {
        logger.info(`[billing-backup] Startup cleanup: ${backupCleanup.deletedCount} file dihapus, tersisa ${backupCleanup.kept.length}`);
    }
} catch (backupCleanupErr) {
    logger.warn(`[billing-backup] Startup cleanup gagal: ${backupCleanupErr.message}`);
}

// Import auto GenieACS setup untuk development (DISABLED - menggunakan web interface)
// const { autoGenieACSSetup } = require('./config/autoGenieACSSetup');

// Import technician sync service for hot-reload
const technicianSync = {
    start() {
        const fs = require('fs');
        const sqlite3 = require('sqlite3').verbose();
        const { getSettingsWithCache } = require('./config/settingsManager');
        
        const db = new sqlite3.Database('./data/billing.db');
        
        const sync = () => {
            const sql = `CREATE TABLE IF NOT EXISTS technicians (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                phone TEXT UNIQUE NOT NULL,
                role TEXT NOT NULL DEFAULT 'technician',
                email TEXT,
                notes TEXT,
                is_active INTEGER DEFAULT 1 CHECK (is_active IN (0, 1)),
                area_coverage TEXT,
                whatsapp_group TEXT,
                created_at DATETIME DEFAULT (datetime('now','localtime')),
                updated_at DATETIME DEFAULT (datetime('now','localtime')),
                last_login DATETIME
            )`;
            db.run(sql, (createErr) => {
                if (createErr) {
                    console.error('Failed to ensure technicians table:', createErr.message);
                    return;
                }
                // Migrate missing columns for older databases
                const migrations = [
                    'ALTER TABLE technicians ADD COLUMN join_date DATETIME',
                    'ALTER TABLE technicians ADD COLUMN whatsapp_group_id TEXT',
                    'ALTER TABLE technicians ADD COLUMN password TEXT'
                ];
                migrations.forEach(m => {
                    db.run(m, (err) => {
                        if (err && !err.message.includes('duplicate column')) {
                            // Column already exists, ignore
                        }
                    });
                });
                // Legacy settings.json technician sync removed
            });
        };
        
        fs.watchFile('settings.json', { interval: 1000 }, sync);
        sync(); // Initial sync
        console.log('🔄 Technician auto-sync enabled - settings.json changes will auto-update technicians');
    }
};

// Start technician sync service
technicianSync.start();
// Dipisah dari SKIP_HEAVY supaya OLT bisa di-on mipil tanpa monitor PPPoE.
if (String(process.env.SKIP_OLT_SYNC || '').trim() === '1') {
    logger.warn('[BOOT] SKIP_OLT_SYNC=1 — OLT sync scheduler tidak di-start');
} else {
    oltSyncScheduler.start();
}

// Import collector sync service
const collectorSync = {
    start() {
        const sqlite3 = require('sqlite3').verbose();
        const db = new sqlite3.Database('./data/billing.db');
        
        const sync = () => {
            const tables = [
                // Table: collectors
                `CREATE TABLE IF NOT EXISTS collectors (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    phone TEXT UNIQUE NOT NULL,
                    email TEXT,
                    address TEXT,
                    status TEXT DEFAULT 'active' CHECK(status IN ('active', 'inactive', 'suspended')),
                    commission_rate DECIMAL(5,2) DEFAULT 5.00,
                    password TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime'))
                )`,
                // Table: collector_payments
                `CREATE TABLE IF NOT EXISTS collector_payments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collector_id INTEGER NOT NULL,
                    customer_id INTEGER NOT NULL,
                    invoice_id INTEGER NOT NULL,
                    payment_amount DECIMAL(15,2) NOT NULL,
                    commission_amount DECIMAL(15,2) NOT NULL,
                    payment_method TEXT DEFAULT 'cash' CHECK(payment_method IN ('cash', 'transfer', 'other')),
                    payment_date DATETIME DEFAULT (datetime('now','localtime')),
                    notes TEXT,
                    status TEXT DEFAULT 'completed' CHECK(status IN ('completed', 'pending', 'cancelled')),
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (collector_id) REFERENCES collectors(id),
                    FOREIGN KEY (customer_id) REFERENCES customers(id),
                    FOREIGN KEY (invoice_id) REFERENCES invoices(id)
                )`,
                // Table: collector_assignments
                `CREATE TABLE IF NOT EXISTS collector_assignments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collector_id INTEGER NOT NULL,
                    customer_id INTEGER NOT NULL,
                    assigned_date DATETIME DEFAULT (datetime('now','localtime')),
                    status TEXT DEFAULT 'active' CHECK(status IN ('active', 'completed', 'cancelled')),
                    notes TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (collector_id) REFERENCES collectors(id),
                    FOREIGN KEY (customer_id) REFERENCES customers(id),
                    UNIQUE(collector_id, customer_id)
                )`,
                // Table: collector_areas
                `CREATE TABLE IF NOT EXISTS collector_areas (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    collector_id INTEGER NOT NULL,
                    area TEXT NOT NULL,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    UNIQUE(collector_id, area),
                    FOREIGN KEY (collector_id) REFERENCES collectors(id) ON DELETE CASCADE
                )`
            ];

            tables.forEach(sql => {
                db.run(sql, (err) => {
                    if (err) console.error('Failed to ensure collector table:', err.message);
                });
            });

            // Ensure password column exists if table was already created without it
            db.run('ALTER TABLE collectors ADD COLUMN password TEXT', (err) => {
                if (err && !err.message.includes('duplicate column')) {
                    // Ignore other errors
                }
            });

            // Migrate missing columns for collector_payments
            const paymentMigrations = [
                'ALTER TABLE collector_payments ADD COLUMN collected_at DATETIME',
                'ALTER TABLE collector_payments ADD COLUMN amount DECIMAL(15,2)',
                'ALTER TABLE collector_payments ADD COLUMN customer_id INTEGER',
                'ALTER TABLE collector_payments ADD COLUMN payment_amount DECIMAL(15,2)',
                'ALTER TABLE collector_payments ADD COLUMN commission_amount DECIMAL(15,2)',
                'ALTER TABLE collector_payments ADD COLUMN remittance_status TEXT',
                'ALTER TABLE collector_payments ADD COLUMN remittance_id INTEGER',
                'ALTER TABLE collector_payments ADD COLUMN reference_number TEXT',
                'ALTER TABLE collector_payments ADD COLUMN updated_at DATETIME'
            ];
            paymentMigrations.forEach(m => {
                db.run(m, (err) => {
                    if (err && !err.message.includes('duplicate column')) {
                        // Column already exists, ignore
                    }
                });
            });
            // Backfill customer_id dari invoice (skema lama tanpa kolom / nilai kosong)
            db.run(
                `UPDATE collector_payments
                 SET customer_id = (
                     SELECT i.customer_id FROM invoices i WHERE i.id = collector_payments.invoice_id
                 )
                 WHERE (customer_id IS NULL OR customer_id = 0)
                   AND invoice_id IS NOT NULL`,
                () => {}
            );
        };
        
        sync();
        console.log('🔄 Collector system sync enabled');
    }
};

// Start collector sync service
collectorSync.start();

// Import voucher sync service
const voucherSync = {
    start() {
        const sqlite3 = require('sqlite3').verbose();
        const db = new sqlite3.Database('./data/billing.db');
        
        const sync = () => {
            const sql = `CREATE TABLE IF NOT EXISTS voucher_revenue (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE,
                price DECIMAL(10,2) NOT NULL DEFAULT 0,
                profile TEXT,
                status TEXT DEFAULT 'unpaid' CHECK(status IN ('unpaid', 'paid')),
                created_at DATETIME DEFAULT (datetime('now','localtime')),
                used_at DATETIME,
                usage_count INTEGER DEFAULT 0,
                notes TEXT
            )`;
            db.run(sql, (err) => {
                if (err) console.error('Failed to ensure voucher_revenue table:', err.message);
                else {
                    // Create indexes for better performance
                    const indexes = [
                        'CREATE INDEX IF NOT EXISTS idx_voucher_revenue_username ON voucher_revenue(username)',
                        'CREATE INDEX IF NOT EXISTS idx_voucher_revenue_status ON voucher_revenue(status)',
                        'CREATE INDEX IF NOT EXISTS idx_voucher_revenue_created_at ON voucher_revenue(created_at)'
                    ];
                    indexes.forEach(idx => {
                        db.run(idx, (idxErr) => {
                            if (idxErr) console.error('Failed to create voucher index:', idxErr.message);
                        });
                    });
                }
            });
        };
        
        sync();
        console.log('🔄 Voucher system sync enabled');
    }
};

// Start voucher sync service
voucherSync.start();

// Import employee sync service
const employeeSync = {
    start() {
        const sqlite3 = require('sqlite3').verbose();
        const db = new sqlite3.Database('./data/billing.db');
        
        const sync = () => {
            const tables = [
                `CREATE TABLE IF NOT EXISTS employees (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    nama_lengkap TEXT NOT NULL,
                    nik TEXT NOT NULL,
                    alamat TEXT,
                    no_hp TEXT,
                    email TEXT,
                    jabatan TEXT,
                    area_id INTEGER,
                    shift_id INTEGER,
                    tanggal_masuk DATE,
                    status TEXT DEFAULT 'aktif' CHECK(status IN ('aktif', 'nonaktif')),
                    gaji_pokok DECIMAL(15,2) DEFAULT 0,
                    foto_path TEXT,
                    public_code TEXT,
                    tenant_id INTEGER NOT NULL DEFAULT 1,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (area_id) REFERENCES areas(id),
                    FOREIGN KEY (shift_id) REFERENCES attendance_shifts(id)
                )`,
                `CREATE TABLE IF NOT EXISTS employee_attendance (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    employee_id INTEGER NOT NULL,
                    date DATE NOT NULL,
                    check_in DATETIME,
                    check_out DATETIME,
                    status TEXT CHECK(status IN ('hadir', 'izin', 'sakit', 'alpha')),
                    notes TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    UNIQUE(employee_id, date),
                    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
                )`,
                `CREATE TABLE IF NOT EXISTS employee_payroll (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    employee_id INTEGER NOT NULL,
                    period_month INTEGER NOT NULL,
                    period_year INTEGER NOT NULL,
                    gaji_pokok DECIMAL(15,2) DEFAULT 0,
                    tunjangan DECIMAL(15,2) DEFAULT 0,
                    bonus DECIMAL(15,2) DEFAULT 0,
                    potongan DECIMAL(15,2) DEFAULT 0,
                    total_gaji DECIMAL(15,2) DEFAULT 0,
                    status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'paid')),
                    payment_date DATETIME,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    UNIQUE(employee_id, period_month, period_year),
                    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
                )`,
                `CREATE TABLE IF NOT EXISTS employee_leave_requests (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    employee_id INTEGER NOT NULL,
                    request_type TEXT NOT NULL CHECK(request_type IN ('izin', 'cuti')),
                    start_date DATE NOT NULL,
                    end_date DATE NOT NULL,
                    reason TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
                    requested_by TEXT,
                    approved_by TEXT,
                    approved_at DATETIME,
                    approval_notes TEXT,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
                )`,
                `CREATE TABLE IF NOT EXISTS employee_overtime_requests (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    employee_id INTEGER NOT NULL,
                    overtime_date DATE NOT NULL,
                    start_time TEXT NOT NULL,
                    end_time TEXT NOT NULL,
                    duration_hours REAL NOT NULL DEFAULT 0,
                    reason TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
                    requested_by TEXT,
                    approved_by TEXT,
                    approved_at DATETIME,
                    approval_notes TEXT,
                    tenant_id INTEGER NOT NULL DEFAULT 1,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime')),
                    FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
                )`,
                `CREATE TABLE IF NOT EXISTS customer_isolir_ledger (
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
                )`,
                `CREATE TABLE IF NOT EXISTS attendance_branches (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    branch_name TEXT NOT NULL,
                    address TEXT,
                    latitude REAL NOT NULL,
                    longitude REAL NOT NULL,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime'))
                )`,
                `CREATE TABLE IF NOT EXISTS attendance_settings (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    lock_gps_enabled INTEGER DEFAULT 0,
                    lock_gps_radius_meters INTEGER DEFAULT 100,
                    method_selfie INTEGER DEFAULT 0,
                    method_qrcode INTEGER DEFAULT 0,
                    method_gps_tag INTEGER DEFAULT 1,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime'))
                )`,
                `CREATE TABLE IF NOT EXISTS attendance_shifts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    shift_name TEXT NOT NULL,
                    check_in_time TEXT NOT NULL,
                    check_out_time TEXT NOT NULL,
                    is_active INTEGER DEFAULT 1,
                    created_at DATETIME DEFAULT (datetime('now','localtime')),
                    updated_at DATETIME DEFAULT (datetime('now','localtime'))
                )`
            ];

            db.serialize(() => {
                for (const sql of tables) {
                    db.run(sql, (err) => {
                        if (err) console.error('Failed to ensure employee table:', err.message);
                    });
                }

                db.run('ALTER TABLE employees ADD COLUMN shift_id INTEGER', (err) => {
                    if (err && !err.message.includes('duplicate column')) {
                        console.error('Failed to add shift_id to employees:', err.message);
                    }
                });
                db.run('ALTER TABLE employees ADD COLUMN public_code TEXT', (err) => {
                    if (err && !String(err.message).includes('duplicate column')) {
                        console.error('Failed to add public_code to employees:', err.message);
                    }
                });
                db.run('ALTER TABLE employees ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1', (err) => {
                    if (err && !String(err.message).includes('duplicate column')) {
                        console.error('Failed to add tenant_id to employees:', err.message);
                    }
                });

                // Drop UNIQUE(nik) global → unik per tenant (tenant_id, nik)
                db.get(`SELECT sql FROM sqlite_master WHERE type='table' AND name='employees'`, (err, row) => {
                    if (err) {
                        console.error('Failed to inspect employees schema:', err.message);
                        return ensureEmployeeNikIndexes(db);
                    }
                    const sql = String((row && row.sql) || '');
                    const hasGlobalNikUnique = /nik\s+TEXT\s+UNIQUE/i.test(sql) || /UNIQUE\s*\(\s*nik\s*\)/i.test(sql);
                    if (!hasGlobalNikUnique) {
                        return ensureEmployeeNikIndexes(db);
                    }
                    console.log('🔄 Migrating employees: UNIQUE(nik) global → (tenant_id, nik)');
                    db.run('PRAGMA foreign_keys=OFF', () => {
                        db.run('BEGIN IMMEDIATE', (beginErr) => {
                            if (beginErr) {
                                console.error('employees migrate begin failed:', beginErr.message);
                                db.run('PRAGMA foreign_keys=ON');
                                return;
                            }
                            db.run('DROP TABLE IF EXISTS employees__mt', (dropMtErr) => {
                                if (dropMtErr) {
                                    console.error('employees__mt drop failed:', dropMtErr.message);
                                    db.run('ROLLBACK');
                                    db.run('PRAGMA foreign_keys=ON');
                                    return;
                                }
                                db.run(`
                                    CREATE TABLE employees__mt (
                                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                                        nama_lengkap TEXT NOT NULL,
                                        nik TEXT NOT NULL,
                                        alamat TEXT,
                                        no_hp TEXT,
                                        email TEXT,
                                        jabatan TEXT,
                                        area_id INTEGER,
                                        shift_id INTEGER,
                                        tanggal_masuk DATE,
                                        status TEXT DEFAULT 'aktif' CHECK(status IN ('aktif', 'nonaktif')),
                                        gaji_pokok DECIMAL(15,2) DEFAULT 0,
                                        foto_path TEXT,
                                        public_code TEXT,
                                        tenant_id INTEGER NOT NULL DEFAULT 1,
                                        created_at DATETIME DEFAULT (datetime('now','localtime')),
                                        updated_at DATETIME DEFAULT (datetime('now','localtime')),
                                        FOREIGN KEY (area_id) REFERENCES areas(id),
                                        FOREIGN KEY (shift_id) REFERENCES attendance_shifts(id)
                                    )
                                `, (createErr) => {
                                    if (createErr) {
                                        console.error('employees__mt create failed:', createErr.message);
                                        db.run('ROLLBACK');
                                        db.run('PRAGMA foreign_keys=ON');
                                        return;
                                    }
                                    db.run(`
                                        INSERT INTO employees__mt (
                                            id, nama_lengkap, nik, alamat, no_hp, email, jabatan, area_id, shift_id,
                                            tanggal_masuk, status, gaji_pokok, foto_path, public_code, tenant_id, created_at, updated_at
                                        )
                                        SELECT
                                            id, nama_lengkap, nik, alamat, no_hp, email, jabatan, area_id, shift_id,
                                            tanggal_masuk, status, gaji_pokok, foto_path, public_code,
                                            COALESCE(tenant_id, 1), created_at, updated_at
                                        FROM employees
                                    `, (copyErr) => {
                                        if (copyErr) {
                                            console.error('employees migrate copy failed:', copyErr.message);
                                            db.run('ROLLBACK');
                                            db.run('PRAGMA foreign_keys=ON');
                                            return;
                                        }
                                        db.run('DROP TABLE employees', (dropErr) => {
                                            if (dropErr) {
                                                console.error('employees drop failed:', dropErr.message);
                                                db.run('ROLLBACK');
                                                db.run('PRAGMA foreign_keys=ON');
                                                return;
                                            }
                                            db.run('ALTER TABLE employees__mt RENAME TO employees', (renameErr) => {
                                                if (renameErr) {
                                                    console.error('employees rename failed:', renameErr.message);
                                                    db.run('ROLLBACK');
                                                    db.run('PRAGMA foreign_keys=ON');
                                                    return;
                                                }
                                                db.run('COMMIT', (commitErr) => {
                                                    db.run('PRAGMA foreign_keys=ON');
                                                    if (commitErr) {
                                                        console.error('employees migrate commit failed:', commitErr.message);
                                                        return;
                                                    }
                                                    console.log('✅ employees UNIQUE(nik) migrated to per-tenant');
                                                    ensureEmployeeNikIndexes(db);
                                                });
                                            });
                                        });
                                    });
                                });
                            });
                        });
                    });
                });
            });
        };

        function ensureEmployeeNikIndexes(dbConn) {
            dbConn.run('CREATE INDEX IF NOT EXISTS idx_employees_tenant_id ON employees(tenant_id)', (err) => {
                if (err) console.error('Failed employees tenant_id index:', err.message);
            });
            dbConn.run(
                'CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_tenant_nik ON employees(tenant_id, nik)',
                (err) => {
                    if (err) console.error('Failed employees (tenant_id, nik) unique index:', err.message);
                }
            );
            dbConn.run(
                'CREATE UNIQUE INDEX IF NOT EXISTS idx_employees_public_code ON employees(public_code) WHERE public_code IS NOT NULL',
                (err) => {
                    if (err) console.error('Failed employees public_code index:', err.message);
                }
            );
        }
        
        sync();
        console.log('🔄 Employee system sync enabled');
    }
};

// Start employee sync service
employeeSync.start();

// Warehouse (manajemen gudang) — tabel di billing.db
const warehouseSync = {
    start() {
        const sqlite3 = require('sqlite3').verbose();
        const db = new sqlite3.Database('./data/billing.db');
        const sync = () => {
            const tables = [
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
            const indexes = [
                'CREATE INDEX IF NOT EXISTS idx_wh_units_code ON warehouse_units(public_code)',
                'CREATE INDEX IF NOT EXISTS idx_wh_units_item_status ON warehouse_units(item_id, status)',
                'CREATE INDEX IF NOT EXISTS idx_wh_units_batch ON warehouse_units(inbound_batch_id)',
                'CREATE INDEX IF NOT EXISTS idx_wh_batches_item ON warehouse_inbound_batches(item_id)',
                'CREATE INDEX IF NOT EXISTS idx_wh_batches_created ON warehouse_inbound_batches(created_at)'
            ];
            db.serialize(() => {
                for (const sql of tables) {
                    db.run(sql, (err) => {
                        if (err) console.error('Failed to ensure warehouse table:', err.message);
                    });
                }
                db.run('ALTER TABLE warehouse_units ADD COLUMN outbound_recipient TEXT', (err) => {
                    if (err && !String(err.message).includes('duplicate column')) {
                        console.error('Warehouse migrate outbound_recipient:', err.message);
                    }
                });
                db.run('ALTER TABLE warehouse_units ADD COLUMN outbound_employee_id INTEGER', (err) => {
                    if (err && !String(err.message).includes('duplicate column')) {
                        console.error('Warehouse migrate outbound_employee_id:', err.message);
                    }
                });
                for (const sql of indexes) {
                    db.run(sql, (err) => {
                        if (err) console.error('Failed to ensure warehouse index:', err.message);
                    });
                }
            });
        };
        sync();
        console.log('📦 Warehouse module sync enabled');
    }
};
warehouseSync.start();

// Inisialisasi aplikasi Express
const app = express();
app.set('trust proxy', true);
const { applyLaunchSecurity, installSecurityErrorHandler } = require('./middleware/launchSecurity');
applyLaunchSecurity(app);

// Import route adminAuth
const { router: adminAuthRouter, adminAuth } = require('./routes/adminAuth');
const cors = require('cors');

// Import license route
const licenseRouter = require('./routes/license');
const { router: apiAuthRouter } = require('./routes/api/auth');
const mobileAdapterRouter = require('./routes/api/mobileAdapter');
const apiCustomersRouter = require('./routes/api/customers');
const apiRoutersRouter = require('./routes/api/routers');
const apiPackagesRouter = require('./routes/api/packages');
const apiTroubleRouter = require('./routes/api/trouble-reports');
const apiAgentsRouter = require('./routes/api/agents');
const apiInstallationsRouter = require('./routes/api/installations');
const apiTechniciansRouter = require('./routes/api/technicians');
const apiVouchersRouter = require('./routes/api/vouchers');
const apiSettingsRouter = require('./routes/api/settings');
const apiCollectorsRouter = require('./routes/api/collectors');
const apiSystemRouter = require('./routes/api/system');
const apiPublicEndpointRouter = require('./routes/api/public-endpoint');
const apiOltsRouter = require('./routes/api/olts');
const customerPortalV1Router = require('./routes/api/customerPortalV1');
const unifiedAuthRouter = require('./routes/unifiedAuth');
const managementPortalRouter = require('./routes/managementPortal');
const companySiteRouter = require('./routes/companySite');
const { resolveTenantMiddleware, isCentralHost } = require('./middleware/resolveTenant');
const tenantStore = require('./config/platform/tenantStore');

// Import middleware untuk access control (harus diimport sebelum digunakan)
const { blockTechnicianAccess } = require('./middleware/technicianAccessControl');
const { blockSettingsForAreaManager } = require('./middleware/areaManagerAccess');

// Middleware dasar - Optimized
// Tolak probe sampah sebelum body parser/session
app.use((req, res, next) => {
  const p = String(req.path || '');
  if (p.startsWith('/athena/') || p === '/b/frv2_client_track' || p.startsWith('/b/frv2_client_track')) {
    res.status(404).end();
    return;
  }
  next();
});

app.use(compression({
  filter: (req, res) => {
    const p = String((req && req.originalUrl) || (req && req.path) || '');
    if (p.indexOf('/notifications/stream') !== -1) return false;
    return compression.filter(req, res);
  }
})); // Tambahkan kompresi gzip/brotli untuk mempercepat loading di web & mobile
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Enable CORS for mobile app access - Enhanced for Web Development
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);
    const allowed = String(process.env.CORS_ORIGINS || '')
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (!allowed.length || allowed.includes('*') || allowed.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Tenant']
}));

// Static files dengan cache
app.use('/public', express.static(path.join(__dirname, 'public'), {
  maxAge: '7d', // Cache static files untuk 7 hari
  etag: true
}));
const sessionDataDir = path.join(__dirname, 'data');
if (!fs.existsSync(sessionDataDir)) {
  fs.mkdirSync(sessionDataDir, { recursive: true });
}

const DEFAULT_ADMIN_SESSION_TIMEOUT_MINUTES = 60;
function getAdminSessionTimeoutMinutes() {
  const raw =
    process.env.ADMIN_SESSION_TIMEOUT_MINUTES ||
    getSetting('admin_session_timeout_minutes', DEFAULT_ADMIN_SESSION_TIMEOUT_MINUTES);
  const minutes = Number(raw);
  if (!Number.isFinite(minutes)) return DEFAULT_ADMIN_SESSION_TIMEOUT_MINUTES;
  return Math.min(Math.max(Math.round(minutes), 5), 24 * 60);
}

function getAdminSessionTimeoutMs() {
  return getAdminSessionTimeoutMinutes() * 60 * 1000;
}

app.use(session({
  secret: process.env.SESSION_SECRET || getSetting('session_secret', 'kalimasada-billing-secret-key-ganti-ini'),
  store: new SQLiteStore({
    db: 'sessions.db',
    dir: sessionDataDir,
    concurrentDb: true
  }),
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    secure: 'auto',
    maxAge: getAdminSessionTimeoutMs(),
    httpOnly: true,
    sameSite: 'lax'
  },
  name: 'admin_session'
}));

app.use((req, res, next) => {
  // Expose ke view agar idle timeout client selalu sinkron dengan setting
  try {
    res.locals.adminSessionTimeoutMinutes = getAdminSessionTimeoutMinutes();
  } catch (_e) {
    res.locals.adminSessionTimeoutMinutes = DEFAULT_ADMIN_SESSION_TIMEOUT_MINUTES;
  }

  if (!req.session?.isAdmin && !req.session?.isAreaManager) {
    return next();
  }

  const now = Date.now();
  const timeoutMs = getAdminSessionTimeoutMs();
  const lastActivityAt = Number(req.session.lastActivityAt || now);
  const isExpired = now - lastActivityAt > timeoutMs;

  if (isExpired) {
    return req.session.destroy(() => {
      res.clearCookie('admin_session');
      const wantsJson = req.xhr || req.path.startsWith('/api/') || req.get('accept')?.includes('application/json');
      if (wantsJson) {
        return res.status(401).json({
          success: false,
          message: 'Sesi login berakhir karena tidak ada aktivitas. Silakan login kembali.'
        });
      }
      return res.redirect('/login?timeout=1');
    });
  }

  req.session.lastActivityAt = now;
  req.session.cookie.maxAge = timeoutMs;
  return next();
});

// Login unduhan situs perusahaan (apex). Dipasang sebelum tenant agar Host kalimasada-app.com tidak ditolak.
app.use('/api/company-site', companySiteRouter);

// Kalimasada SaaS — Management Portal & tenant context (shared DB)
app.use('/management', managementPortalRouter);
// Redirect URL lama /platform → /management
app.use('/platform', (req, res) => {
  const target = '/management' + (req.url === '/' ? '' : req.url);
  return res.redirect(301, target);
});

app.use((req, res, next) => {
  if (isCentralHost(req.get('host')) && req.path === '/') {
    return res.redirect('/management/login');
  }
  if (isCentralHost(req.get('host')) && req.path === '/login') {
    return res.redirect('/management/login');
  }
  return next();
});

// Favicon portal manage (logo navy) — jangan pakai favicon tenant (latar putih)
const MANAGEMENT_FAVICON_FILES = {
  '/favicon.ico': path.join(__dirname, 'public/img/management-favicon.ico'),
  '/favicon-16x16.png': path.join(__dirname, 'public/img/management-favicon-16.png'),
  '/favicon-32x32.png': path.join(__dirname, 'public/img/management-favicon-32.png'),
  '/apple-touch-icon.png': path.join(__dirname, 'public/img/management-apple-touch.png'),
};
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (!isCentralHost(req.get('host'))) return next();
  const file = MANAGEMENT_FAVICON_FILES[req.path];
  if (!file) return next();
  res.setHeader('Cache-Control', 'public, max-age=86400');
  return res.sendFile(file);
});

app.use(resolveTenantMiddleware);

const { attachTenantAppSettings } = require('./config/platform/tenantAppSettings');
app.use((req, res, next) => {
  if (req.path === '/admin' || req.path.startsWith('/admin/')) {
    return attachTenantAppSettings(req, res, next);
  }
  return next();
});

// Route khusus untuk login mobile (harus sebelum semua route admin)
app.get('/admin/login/mobile', (req, res) => {
    try {
        const { getSettingsWithCache } = require('./config/settingsManager');
        const appSettings = getSettingsWithCache();
        
        console.log('🔍 Rendering mobile login page...');
        res.render('admin/mobile-login', { 
            error: null,
            success: null,
            appSettings: appSettings
        });
    } catch (error) {
        console.error('❌ Error rendering mobile login:', error);
        res.status(500).send('Error loading mobile login page');
    }
});

// POST untuk login mobile
app.post('/admin/login/mobile', async (req, res) => {
    try {
        // Check license status sebelum proses login
        const { isLicenseValid, isTrialExpired } = require('./config/licenseManager');
        const licenseValid = await isLicenseValid();
        
        if (!licenseValid) {
            const trialExpired = await isTrialExpired();
            
            if (trialExpired) {
                return res.render('admin/mobile-login', { 
                    error: 'Trial period telah berakhir. Silakan aktivasi license key terlebih dahulu.',
                    success: null,
                    appSettings: { companyHeader: 'ISP Monitor' },
                    licenseExpired: true
                });
            }
        }
        
        const { username, password } = req.body;
        const { getSetting, setSetting } = require('./config/settingsManager');
        const { isBcryptHash, verifyAdminPassword, hashAdminPassword } = require('./utils/adminPassword');
        
        const credentials = {
            username: getSetting('admin_username', 'admin'),
            password: getSetting('admin_password', 'admin')
        };

        if (!username || !password) {
            return res.render('admin/mobile-login', { 
                error: 'Username dan password harus diisi!',
                success: null,
                appSettings: { companyHeader: 'ISP Monitor' }
            });
        }

        if (username === credentials.username && await verifyAdminPassword(password, credentials.password)) {
            if (!isBcryptHash(credentials.password)) {
                hashAdminPassword(password).then((hashed) => setSetting('admin_password', hashed))
                    .catch((err) => console.warn('[SECURITY] gagal menyimpan hash password admin:', err.message));
            }
            req.session.isAdmin = true;
            req.session.adminUsername = username;
            req.session.lastActivityAt = Date.now();

            return req.session.save((saveErr) => {
                if (saveErr) {
                    console.error('Mobile login session save failed:', saveErr);
                    return res.render('admin/mobile-login', {
                        error: 'Gagal menyimpan sesi. Silakan coba lagi.',
                        success: null,
                        appSettings: { companyHeader: 'ISP Monitor' }
                    });
                }
                res.redirect('/admin/billing/mobile');
            });
        } else {
            res.render('admin/mobile-login', { 
                error: 'Username atau password salah!',
                success: null,
                appSettings: { companyHeader: 'ISP Monitor' }
            });
        }
    } catch (error) {
        console.error('Login error:', error);
        res.render('admin/mobile-login', { 
            error: 'Terjadi kesalahan saat login!',
            success: null,
            appSettings: { companyHeader: 'ISP Monitor' }
        });
    }
});

// Redirect untuk mobile login
app.get('/admin/mobile', (req, res) => {
    res.redirect('/admin/login/mobile');
});

// Gunakan route adminAuth untuk /admin
app.use('/admin', adminAuthRouter);

// Gunakan route license (harus setelah adminAuth tapi sebelum routes yang memerlukan auth)
app.use('/admin', licenseRouter);

// Import dan gunakan route adminDashboard
const adminDashboardRouter = require('./routes/adminDashboard');
app.use('/admin', blockTechnicianAccess, adminDashboardRouter);

// Import dan gunakan route adminGenieacs
const adminGenieacsRouter = require('./routes/adminGenieacs');
app.use('/admin', blockTechnicianAccess, adminGenieacsRouter);

// Import dan gunakan route adminMappingNew
const adminMappingNewRouter = require('./routes/adminMappingNew');
app.use('/admin', blockTechnicianAccess, adminMappingNewRouter);

// Import dan gunakan route adminMikrotik
const adminMikrotikRouter = require('./routes/adminMikrotik');
app.use('/admin', blockTechnicianAccess, adminMikrotikRouter);

// Static IP Connection (overlay pelanggan billing — tidak menyentuh RADIUS/PPPoE)
const adminStaticIpRouter = require('./routes/adminStaticIp');
app.use('/admin/static-ip', blockTechnicianAccess, adminAuth, adminStaticIpRouter);

// Import dan gunakan route adminRadius (Setting RADIUS)
const adminRadiusRouter = require('./routes/adminRadius');
app.use('/admin', blockTechnicianAccess, adminRadiusRouter);

// Import dan gunakan route adminRouters (NAS management)
const adminRoutersRouter = require('./routes/adminRouters');
app.use('/admin', blockTechnicianAccess, adminRoutersRouter);

// Import dan gunakan route adminGenieacsServers
const adminGenieacsServersRouter = require('./routes/adminGenieacsServers');
app.use('/admin', blockTechnicianAccess, adminGenieacsServersRouter);

// Import dan gunakan route adminConnectionSettings (Setting Mikrotik - NAS/Routers only)
const adminConnectionSettingsRouter = require('./routes/adminConnectionSettings');
app.use('/admin', blockTechnicianAccess, adminConnectionSettingsRouter);

// Import dan gunakan route adminGenieacsSetting (GenieACS Setting)
const adminGenieacsSettingRouter = require('./routes/adminGenieacsSetting');
app.use('/admin', blockTechnicianAccess, adminGenieacsSettingRouter);

// Import dan gunakan route adminHotspot
const adminHotspotRouter = require('./routes/adminHotspot');
app.use('/admin/hotspot', blockTechnicianAccess, adminHotspotRouter);

// Import dan gunakan route adminMember
const adminMemberRouter = require('./routes/adminMember');
app.use('/admin/member', blockTechnicianAccess, adminMemberRouter);

// Blokir Manager Area dari Settingan / payment-settings / restart (global di /admin)
app.use('/admin', blockSettingsForAreaManager);

// Import dan gunakan route adminSetting
const { router: adminSettingRouter } = require('./routes/adminSetting');
app.use('/admin/settings', blockTechnicianAccess, adminAuth, adminSettingRouter);

// Import dan gunakan route configValidation
const configValidationRouter = require('./routes/configValidation');
app.use('/admin/config', blockTechnicianAccess, configValidationRouter);

// Import dan gunakan route adminTroubleReport
const adminTroubleReportRouter = require('./routes/adminTroubleReport');
app.use('/admin/trouble', blockTechnicianAccess, adminAuth, adminTroubleReportRouter);

// Import dan gunakan route adminBilling (dipindah ke bawah agar tidak mengganggu route login)
const adminBillingRouter = require('./routes/adminBilling');
app.use('/admin/billing', blockTechnicianAccess, adminAuth, adminBillingRouter);

const adminWarehouseRouter = require('./routes/adminWarehouse');
app.use('/admin/warehouse', blockTechnicianAccess, adminAuth, adminWarehouseRouter);

// Import dan gunakan route adminGoodsInvoice
const adminGoodsInvoiceRouter = require('./routes/adminGoodsInvoice');
app.use('/admin/billing/goods-invoices', blockTechnicianAccess, adminAuth, adminGoodsInvoiceRouter);

// Import dan gunakan route adminInstallationJobs
const adminInstallationJobsRouter = require('./routes/adminInstallationJobs');
app.use('/admin/installations', blockTechnicianAccess, adminAuth, adminInstallationJobsRouter);

// Import dan gunakan route adminTechnicians
const adminTechniciansRouter = require('./routes/adminTechnicians');
app.use('/admin/technicians', blockTechnicianAccess, adminAuth, adminTechniciansRouter);

// Import dan gunakan route agentAuth
const { router: agentAuthRouter } = require('./routes/agentAuth');
app.use('/agent', agentAuthRouter);

// Import dan gunakan route agent
const agentRouter = require('./routes/agent');
app.use('/agent', agentRouter);

// Import dan gunakan route adminAgents
const adminAgentsRouter = require('./routes/adminAgents');
app.use('/admin', blockTechnicianAccess, adminAuth, adminAgentsRouter);

// Import dan gunakan route adminEmployees
const adminEmployeesRouter = require('./routes/adminEmployees');
app.use('/admin/employees', blockTechnicianAccess, adminAuth, adminEmployeesRouter);

// Import dan gunakan route adminVoucherPricing
const adminVoucherPricingRouter = require('./routes/adminVoucherPricing');
app.use('/admin/voucher-pricing', blockTechnicianAccess, adminAuth, adminVoucherPricingRouter);

// Import dan gunakan route adminCableNetwork
const adminCableNetworkRouter = require('./routes/adminCableNetwork');
app.use('/admin/cable-network', blockTechnicianAccess, adminAuth, adminCableNetworkRouter);

const adminOltManagementRouter = require('./routes/adminOltManagement');
app.use('/admin', blockTechnicianAccess, adminAuth, adminOltManagementRouter);

// Import dan gunakan route adminCollectors
const adminCollectorsRouter = require('./routes/adminCollectors');
app.use('/admin/collectors', blockTechnicianAccess, adminCollectorsRouter);

// Import dan gunakan route adminAreaManagers (hanya admin utama)
const adminAreaManagersRouter = require('./routes/adminAreaManagers');
app.use('/admin/area-managers', blockTechnicianAccess, adminAuth, adminAreaManagersRouter);

const adminMasterExecutivesRouter = require('./routes/adminMasterExecutives');
app.use('/admin/master-executives', blockTechnicianAccess, adminAuth, adminMasterExecutivesRouter);

// Import dan gunakan route cache management
const cacheManagementRouter = require('./routes/cacheManagement');
app.use('/admin/cache', blockTechnicianAccess, cacheManagementRouter);

// Import dan gunakan route payment
const paymentRouter = require('./routes/payment');
app.use('/payment', paymentRouter);

// Import dan gunakan route trouble report untuk pelanggan
const troubleReportRouter = require('./routes/troubleReport');
app.use('/customer/trouble', troubleReportRouter);

// Import dan gunakan route voucher publik
const { router: publicVoucherRouter } = require('./routes/publicVoucher');
app.use('/voucher', publicVoucherRouter);

// Import dan gunakan route public tools
const publicToolsRouter = require('./routes/publicTools');
app.use('/tools', publicToolsRouter);

// Import dan gunakan route hotspot error (untuk menampilkan Reply-Message)
const hotspotErrorRouter = require('./routes/hotspotError');
app.use('/', hotspotErrorRouter);

// Tambahkan webhook endpoint untuk voucher payment
app.use('/webhook/voucher', publicVoucherRouter);

// Konstanta
const VERSION = '1.0.0';

// Variabel global untuk menyimpan status koneksi WhatsApp
// (Tetap, karena status runtime)
global.whatsappStatus = {
    connected: false,
    qrCode: null,
    phoneNumber: null,
    connectedSince: null,
    status: 'disconnected'
};

// Pastikan direktori sesi WhatsApp ada
try {
    const { getBaseSessionPath } = require('./config/baileys-config');
    const sessionDir = getBaseSessionPath();
    if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
        logger.info(`Direktori sesi WhatsApp dibuat: ${sessionDir}`);
    }
} catch (_) {
    const sessionDir = getSetting('whatsapp_session_path', './whatsapp-session');
    if (!fs.existsSync(sessionDir)) {
        fs.mkdirSync(sessionDir, { recursive: true });
        logger.info(`Direktori sesi WhatsApp dibuat: ${sessionDir}`);
    }
}

// Route untuk health check
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        version: VERSION,
        whatsapp: global.whatsappStatus.status
    });
});

// Route untuk mendapatkan status WhatsApp
app.get('/whatsapp/status', (req, res) => {
    res.json({
        status: global.whatsappStatus.status,
        connected: global.whatsappStatus.connected,
        phoneNumber: global.whatsappStatus.phoneNumber,
        connectedSince: global.whatsappStatus.connectedSince
    });
});

// Redirect root ke portal login terpusat
app.get('/', (req, res) => {
  if (isCentralHost(req.get('host'))) {
    return res.redirect('/management/login');
  }
  res.redirect('/login');
});

// Route Login Terpusat
app.use('/login', unifiedAuthRouter);

// Import PPPoE monitoring modules
const pppoeMonitor = require('./config/pppoe-monitor');
const pppoeCommands = require('./config/pppoe-commands');

// Import GenieACS commands module
const genieacsCommands = require('./config/genieacs-commands');

// Import MikroTik commands module
const mikrotikCommands = require('./config/mikrotik-commands');

// Import RX Power Monitor module
const rxPowerMonitor = require('./config/rxPowerMonitor');

// Tambahkan view engine dan static
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
if (process.env.NODE_ENV === 'production') {
  app.set('view cache', true); // Optimasi EJS caching untuk prod
}
const {
  registerFieldCompletionStatic,
  scheduleFieldCompletionCleanup,
  cleanupFieldCompletionImages
} = require('./utils/fieldCompletionStorage');
registerFieldCompletionStatic(app);

app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '7d',
  etag: true,
  setHeaders: (res, filePath) => {
    const normalized = filePath.replace(/\\/g, '/');
    // Portal React: selalu ambil index.html & entry terbaru setelah deploy (hindari UI lama di Chrome mobile)
    if (normalized.includes('/customer-app/index.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  },
}));

// Deep link /customer-app/dashboard — kirim SPA index (setelah static, jika bukan file aset)
const customerPortalIndexFile = path.join(__dirname, 'public', 'customer-app', 'index.html');
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const url = (req.originalUrl || '').split('?')[0];
  if (!url.startsWith('/customer-app')) return next();
  const rel = url.replace(/^\/customer-app\/?/, '');
  if (rel.startsWith('assets/')) return next();
  if (rel && /\.(js|mjs|cjs|css|map|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|json|webmanifest)$/i.test(rel)) {
    return next();
  }
  const fs = require('fs');
  if (!fs.existsSync(customerPortalIndexFile)) return next();
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(customerPortalIndexFile, (err) => (err ? next(err) : undefined));
});

// Import dan gunakan route API dashboard traffic
const apiDashboardRouter = require('./routes/apiDashboard');
// Mobile adapter harus sebelum app.use('/api', …) agar /api/mobile-adapter/* tidak tertelan router /api lain
app.use('/api/mobile-adapter', mobileAdapterRouter);
logger.info('✅ API mobile teknisi: /api/mobile-adapter (cek GET /api/mobile-adapter/health)');
// Customer portal API harus sebelum app.use('/api', …) agar tidak tertelan router /api lain
app.use('/api/customer-portal/v1', customerPortalV1Router);
logger.info('✅ Customer portal API: /api/customer-portal/v1');
app.use('/api', apiDashboardRouter);
app.use('/api/auth', apiAuthRouter);
// NOTE: /login sudah di-mount di baris 555, tidak perlu duplikat di sini
app.use('/api/customers', apiCustomersRouter);
app.use('/api/routers', apiRoutersRouter);
app.use('/api/packages', apiPackagesRouter);
app.use('/api/trouble-reports', apiTroubleRouter);
app.use('/api/agents', apiAgentsRouter);
app.use('/api/installations', apiInstallationsRouter);
app.use('/api/technicians', apiTechniciansRouter);
app.use('/api/vouchers', apiVouchersRouter);
app.use('/api/settings', apiSettingsRouter);
app.use('/api/collectors', apiCollectorsRouter);
app.use('/api/system', apiSystemRouter);
app.use('/api/public', apiPublicEndpointRouter);
app.use('/api', apiOltsRouter);

// Import dan gunakan route Wablas webhook
try {
  const wablasWebhookRouter = require('./routes/wablas-webhook');
  app.use('/', wablasWebhookRouter);
  logger.info('✅ Wablas webhook route loaded');
} catch (e) {
  logger.warn('Wablas webhook route not loaded:', e.message);
}

// Mount customer portal
const customerPortal = require('./routes/customerPortal');
app.use('/customer', customerPortal);

// Mount customer billing portal
const customerBillingRouter = require('./routes/customerBilling');
app.use('/customer/billing', customerBillingRouter);

// Alias singkat ke SPA portal pelanggan (sama host:port dengan billing)
app.get('/portal-pelanggan', (req, res) => res.redirect(302, '/customer-app/'));
app.get('/portal-pelanggan/', (req, res) => res.redirect(302, '/customer-app/'));

// Import dan gunakan route teknisi portal
const { router: technicianAuthRouter } = require('./routes/technicianAuth');
app.use('/technician', technicianAuthRouter);
// Alias Bahasa Indonesia untuk teknisi
app.use('/teknisi', technicianAuthRouter);

// Import dan gunakan route dashboard teknisi
const technicianDashboardRouter = require('./routes/technicianDashboard');
app.use('/technician', technicianDashboardRouter);
// Alias Bahasa Indonesia untuk dashboard teknisi
app.use('/teknisi', technicianDashboardRouter);

// Import dan gunakan route technician cable network
const technicianCableNetworkRouter = require('./routes/technicianCableNetwork');
app.use('/technician', technicianCableNetworkRouter);
// Alias Bahasa Indonesia untuk technician cable network
app.use('/teknisi', technicianCableNetworkRouter);

function normalizeWaNumber(value) {
    const raw = String(value || '').replace(/\D/g, '');
    if (!raw) return '';
    if (raw.startsWith('62')) return raw;
    if (raw.startsWith('0')) return `62${raw.slice(1)}`;
    return raw;
}

function formatDisplayPhone(value) {
    const raw = String(value || '').replace(/\D/g, '');
    if (!raw) return '-';
    if (raw.startsWith('62')) return `0${raw.slice(2)}`;
    return raw;
}

function pickIsolirTenantIdFromRequest(req) {
    const candidates = [
        req.params?.tenantId,
        req.params?.tenant,
        req.tenantId,
        req.tenant?.id,
        req.session?.tenantId,
        req.query.tenant_id,
        req.query.tenant,
    ];
    for (const raw of candidates) {
        const n = parseInt(raw, 10);
        if (Number.isFinite(n) && n > 0) return n;
    }
    // Subdomain slug sebagai ?tenant=slug (bukan angka)
    const slug = String(req.query.tenant || req.params?.tenant || '').trim().toLowerCase();
    if (slug && !/^\d+$/.test(slug)) return { slug };
    return null;
}

function buildIsolirPaymentAccounts(settings = {}) {
    // Prefer nested payment_accounts; fallback ke flat keys pengaturan tenant.
    const nested = settings.payment_accounts && typeof settings.payment_accounts === 'object'
        ? settings.payment_accounts
        : {};
    const bankName = nested.bank_transfer?.bank_name || settings.payment_bank_name || '';
    const accountNumber = nested.bank_transfer?.account_number || settings.payment_account_number || '';
    const accountName = nested.bank_transfer?.account_name || settings.payment_account_holder || '';
    const cashAddress = nested.cash?.office_address || settings.payment_cash_address || '';
    const cashHours = nested.cash?.office_hours || settings.payment_cash_hours || '';

    const paymentAccounts = {};
    if (bankName || accountNumber || accountName) {
        paymentAccounts.bank_transfer = {
            bank_name: bankName,
            account_number: accountNumber,
            account_name: accountName,
        };
    }
    if (cashAddress || cashHours) {
        paymentAccounts.cash = {
            office_address: cashAddress,
            office_hours: cashHours,
        };
    }
    return paymentAccounts;
}

function pickIsolirSetting(settings, key, fallback = '') {
    if (!settings || typeof settings !== 'object') return fallback;
    const val = settings[key];
    if (val === undefined || val === null || val === '') return fallback;
    return val;
}

async function renderIsolirPage(req, res) {
    try {
        const { getPublicAppBaseUrl } = require('./config/public-endpoint');
        const { getFullSettingsForTenantId } = require('./config/platform/tenantSettingsManager');
        const { runWithTenant } = require('./config/platform/tenantContext');
        const tenantStore = require('./config/platform/tenantStore');
        const billingManager = require('./config/billing');
        const { getTenantAppScheme, getTenantHostname } = require('./config/platform/tenantUrls');

        // 1) Resolusi tenant awal dari middleware / query (jangan pakai settings global).
        let tenantHint = pickIsolirTenantIdFromRequest(req);
        let tenantRecord = req.tenant || null;
        let resolvedTenantId = null;

        if (tenantHint && typeof tenantHint === 'object' && tenantHint.slug) {
            try {
                tenantRecord = await tenantStore.getTenantBySubdomain(tenantHint.slug) || tenantRecord;
                if (tenantRecord?.id) resolvedTenantId = Number(tenantRecord.id);
            } catch (_) {}
        } else if (Number.isFinite(tenantHint) && tenantHint > 0) {
            resolvedTenantId = tenantHint;
            if (!tenantRecord || Number(tenantRecord.id) !== resolvedTenantId) {
                try {
                    tenantRecord = await tenantStore.getTenantById(resolvedTenantId);
                } catch (_) {}
            }
        } else if (tenantRecord?.id) {
            resolvedTenantId = Number(tenantRecord.id);
        }

        // Captive portal HTTP tidak membawa ?tenant= — kenali tenant dari IP tunnel VPN router.
        if (!resolvedTenantId) {
            const remoteIp = String(
                (req.headers['x-forwarded-for'] || '').split(',')[0] ||
                req.ip ||
                req.socket?.remoteAddress ||
                ''
            ).trim().replace(/^::ffff:/, '');
            if (remoteIp) {
                try {
                    const vpnService = require('./config/platform/vpnService');
                    const peer = await vpnService.getPeerByTunnelIp(remoteIp);
                    if (peer?.tenant_id) {
                        resolvedTenantId = Number(peer.tenant_id);
                        if (!tenantRecord || Number(tenantRecord.id) !== resolvedTenantId) {
                            try {
                                tenantRecord = await tenantStore.getTenantById(resolvedTenantId);
                            } catch (_) {}
                        }
                        logger.info(`[ISOLIR] Tenant ${resolvedTenantId} dari IP tunnel ${remoteIp}`);
                    }
                } catch (vpnErr) {
                    logger.warn(`[ISOLIR] Lookup peer VPN ${remoteIp}: ${vpnErr.message}`);
                }
            }
        }

        const lookupCustomer = async () => {
            const sessionUsername = req.session && (req.session.customer_username || req.session.username);
            const qUser = (req.query.pppoe || req.query.username || req.query.user || '').toString().trim();
            const qPhone = (req.query.phone || req.query.nohp || '').toString().trim();

            if (sessionUsername) {
                try {
                    const c = await billingManager.getCustomerByUsername(sessionUsername);
                    if (c) return c;
                } catch {}
            }
            if (qUser) {
                try {
                    const c = await billingManager.getCustomerByPPPoE(qUser);
                    if (c) return c;
                } catch {}
                try {
                    const c = await billingManager.getCustomerByUsername(qUser);
                    if (c) return c;
                } catch {}
            }
            if (qPhone) {
                try {
                    const c = await billingManager.getCustomerByPhone(qPhone);
                    if (c) return c;
                } catch {}
            }
            return null;
        };

        // 2) Lookup pelanggan dalam konteks tenant jika sudah diketahui (hindari salah tenant).
        let customer = null;
        if (resolvedTenantId && tenantRecord) {
            customer = await runWithTenant(tenantRecord, lookupCustomer);
        } else if (resolvedTenantId) {
            customer = await runWithTenant({ id: resolvedTenantId }, lookupCustomer);
        } else {
            customer = await lookupCustomer();
        }

        // 3) Tenant dari pelanggan mengalahkan hint yang ambigu, tapi harus konsisten.
        if (customer?.tenant_id) {
            const customerTenantId = Number(customer.tenant_id);
            if (resolvedTenantId && resolvedTenantId !== customerTenantId) {
                logger.warn(
                    `[ISOLIR] Tenant mismatch: hint=${resolvedTenantId} customer=${customer.id} tenant_id=${customerTenantId} — memakai tenant pelanggan`
                );
            }
            resolvedTenantId = customerTenantId;
            if (!tenantRecord || Number(tenantRecord.id) !== customerTenantId) {
                try {
                    tenantRecord = await tenantStore.getTenantById(customerTenantId);
                } catch (_) {}
            }
        }

        // 4) Settings: hanya dari tenant yang teridentifikasi. Tanpa tenant → kosong (jangan bocorkan settings global/tenant lain).
        let settings = {};
        if (resolvedTenantId) {
            try {
                settings = await getFullSettingsForTenantId(resolvedTenantId);
            } catch (settingsErr) {
                logger.warn(`[ISOLIR] Gagal load settings tenant ${resolvedTenantId}: ${settingsErr.message}`);
                settings = {};
            }
        } else {
            // Portal tanpa identitas tenant: jangan tampilkan nomor/QR/alamat global (bisa milik tenant lain).
            settings = {};
            logger.warn('[ISOLIR] Tenant tidak teridentifikasi — menyembunyikan info pembayaran/admin agar tidak bocor lintas tenant');
        }

        const companyHeader = pickIsolirSetting(settings, 'company_header', tenantRecord?.name || 'Isolir');
        const adminWA = normalizeWaNumber(
            pickIsolirSetting(settings, 'contact_whatsapp', '')
            || pickIsolirSetting(settings, 'admins.0', '')
            || pickIsolirSetting(settings, 'contact_phone', '')
            || tenantRecord?.owner_phone
            || ''
        );
        const adminDisplay = formatDisplayPhone(adminWA);

        let billingBaseUrl = getPublicAppBaseUrl();
        const subdomain = tenantRecord?.subdomain || tenantRecord?.slug;
        if (subdomain) {
            try {
                billingBaseUrl = `${getTenantAppScheme()}://${getTenantHostname(subdomain)}`;
            } catch (_) {}
        }

        // Auto-resolve nama pelanggan: query -> data pelanggan -> session -> fallback.
        let customerName = (req.query.nama || req.query.name || '').toString().trim();
        if (!customerName && customer && customer.name) customerName = customer.name;
        if (!customerName) customerName = 'Pelanggan';

        let unpaidInvoices = [];
        if (customer && customer.id) {
            try {
                const fetchInvoices = () => billingManager.getInvoicesByCustomer(customer.id);
                const invoices = (resolvedTenantId && (tenantRecord || resolvedTenantId))
                    ? await runWithTenant(tenantRecord || { id: resolvedTenantId }, fetchInvoices)
                    : await fetchInvoices();
                unpaidInvoices = (invoices || [])
                    .filter((invoice) => String(invoice.status || '').toLowerCase() === 'unpaid')
                    .sort((a, b) => new Date(a.due_date || 0) - new Date(b.due_date || 0));
            } catch (invoiceError) {
                logger.warn(`[ISOLIR] Gagal mengambil invoice customer ${customer.id}: ${invoiceError.message}`);
            }
        }
        const totalUnpaid = unpaidInvoices.reduce((sum, invoice) => sum + (Number(invoice.amount) || 0), 0);

        const logoFile = pickIsolirSetting(settings, 'logo_filename', 'logo.png');
        const logoPath = `/img/${logoFile}`;

        // QR & rekening hanya dari settings tenant ini — tanpa fallback ke settings.json global.
        const paymentAccounts = buildIsolirPaymentAccounts(settings);
        const qrFile = pickIsolirSetting(settings, 'billing_qr_filename', '')
            || pickIsolirSetting(settings, 'qr_filename', '');

        res.render('isolir', {
            companyHeader,
            adminWA,
            adminDisplay,
            customerName: customerName.slice(0, 64),
            customer,
            unpaidInvoices,
            totalUnpaid,
            logoPath,
            paymentAccounts,
            qrFile,
            billingBaseUrl,
            billingPortalUrl: `${billingBaseUrl}/customer-app/dashboard`,
            invoiceUrl: `${billingBaseUrl}/customer-app/tagihan`,
            encodeURIComponent
        });
    } catch (error) {
        console.error('Error rendering isolir page:', error);
        res.status(500).send('Gagal memuat halaman isolir');
    }
}

// Halaman Isolir - tersedia di port utama dan port khusus 8899.
app.get(['/isolir', '/isolir/'], renderIsolirPage);
app.get(['/isolir/t/:tenantId', '/isolir/tenant/:tenantId'], renderIsolirPage);

// Import dan gunakan route tukang tagih (collector)
const { router: collectorAuthRouter } = require('./routes/collectorAuth');
app.use('/collector', collectorAuthRouter);

// Import dan gunakan route dashboard tukang tagih
const collectorDashboardRouter = require('./routes/collectorDashboard');
app.use('/collector', collectorDashboardRouter);

// Inisialisasi WhatsApp Provider Manager (Baileys/Wablas/Meta/Qontak)
try {
    const { getProviderManager } = require('./config/whatsapp-provider-manager');
    const { getActiveWhatsAppProvider } = require('./config/whatsapp-provider-settings');
    const providerManager = getProviderManager();
    
    // Initialize provider manager saat startup
    (async () => {
        try {
            const activeProvider = getActiveWhatsAppProvider();
            await providerManager.initialize();
            logger.info(`✅ WhatsApp provider initialized at startup: ${providerManager.getProviderType() || activeProvider}`);
                
            // Setup message listener untuk API provider yang mendukung webhook command bot
            try {
                const WhatsAppCore = require('./config/whatsapp-core');
                const WhatsAppCommands = require('./config/whatsapp-commands');
                const WhatsAppMessageHandlers = require('./config/whatsapp-message-handlers');
                
                const whatsappCore = new WhatsAppCore();
                const whatsappCommands = new WhatsAppCommands(whatsappCore);
                const messageHandlers = new WhatsAppMessageHandlers(whatsappCore, whatsappCommands);
                
                const provider = providerManager.getProvider();
                if (provider) {
                    provider.onMessage(async (message) => {
                        logger.debug('📥 WhatsApp provider message received, routing to handler');
                        await messageHandlers.handleIncomingMessage(provider, message);
                    });
                    logger.info('✅ WhatsApp provider message listener registered for command bot');
                }
            } catch (listenerError) {
                logger.error('❌ Error setting up WhatsApp provider message listener:', listenerError);
            }
        } catch (error) {
            logger.error('❌ Error initializing WhatsApp Provider Manager:', error);
        }
    })();
} catch (error) {
    logger.warn('⚠️ WhatsApp Provider Manager not available:', error.message);
}

// Inisialisasi WhatsApp dan PPPoE monitoring
try {
    // Cek apakah Baileys enabled sebelum connect
    const { isBaileysEnabled, anyTenantUsesBaileys, listBaileysTenantIds } = require('./config/baileys-config');
    const { isWablasEnabled } = require('./config/wablas-config');
    const { getActiveWhatsAppProvider } = require('./config/whatsapp-provider-settings');
    const hasMikrotikSettings = getSetting('mikrotik_host') && getSetting('mikrotik_user') && getSetting('mikrotik_password');
    const activeProvider = getActiveWhatsAppProvider();
    const useEnhancedPppoeMonitor = isBaileysEnabled() || (activeProvider === 'baileys' && !isWablasEnabled());

    const wireLegacyBotSock = (sock) => {
        if (!sock) return;
        whatsapp.setSock(sock);
        global.whatsappSocket = sock;
        global.getWhatsAppSocket = () => sock;
        pppoeMonitor.setSock(sock);
        try {
            const AgentWhatsAppIntegration = require('./config/agentWhatsAppIntegration');
            const agentWhatsApp = new AgentWhatsAppIntegration(whatsapp);
            agentWhatsApp.initialize();
            console.log('🤖 Agent WhatsApp Commands initialized');
        } catch (e) {
            logger.warn('Agent WhatsApp init skip:', e.message);
        }
        pppoeCommands.setSock(sock);
        genieacsCommands.setSock(sock);
        mikrotikCommands.setSock(sock);
        rxPowerMonitor.setSock(sock);
        try {
            const troubleReport = require('./config/troubleReport');
            troubleReport.setSockInstance(sock);
        } catch (_) { /* optional */ }
    };

    const runPostWhatsAppInits = () => {
        const initAgentTables = () => {
            return new Promise((resolve, reject) => {
                try {
                    const AgentManager = require('./config/agentManager');
                    const agentManager = new AgentManager();
                    console.log('✅ Agent tables created/verified by AgentManager');
                    resolve();
                } catch (error) {
                    console.error('Error initializing agent tables:', error);
                    reject(error);
                }
            });
        };

        initAgentTables().then(() => {
            console.log('Database initialization completed successfully');
        }).catch((err) => {
            console.error('Database initialization failed:', err);
        });

        // Dipisah dari SKIP_HEAVY supaya bisa di-on mipil tanpa menghidupkan semua rem lain.
        const skipPppoeMonitors = String(process.env.SKIP_PPPOE_MONITORS || '').toLowerCase() === '1'
            || String(process.env.SKIP_PPPOE_MONITORS || '').toLowerCase() === 'true';
        if (skipPppoeMonitors) {
            logger.warn('⏸️ SKIP_PPPOE_MONITORS=1 — PPPoE/GenieACS IntervalManager tidak dijalankan saat boot');
        } else {
            if (hasMikrotikSettings) {
                pppoeMonitor.initializePPPoEMonitoring().then(() => {
                    logger.info('PPPoE monitoring initialized');
                }).catch((err) => {
                    logger.error('Error initializing PPPoE monitoring:', err);
                });
            }

            try {
                const intervalManager = require('./config/intervalManager');
                intervalManager.initialize();
                logger.info('Interval Manager initialized with all monitoring systems');
            } catch (err) {
                logger.error('Error initializing Interval Manager:', err);
            }
        }

        try {
            const { startRadiusMaintenanceSchedule } = require('./config/radiusMaintenance');
            startRadiusMaintenanceSchedule();
        } catch (err) {
            logger.error('Error starting RADIUS maintenance schedule:', err);
        }

        try {
            scheduleFieldCompletionCleanup();
            setImmediate(() => {
                cleanupFieldCompletionImages({ aggressive: true, syncDb: true })
                    .then((r) => {
                        logger.info(
                            `[field-completion] Startup cleanup: ${r.deleted} file dihapus (~${Math.round((r.freedBytes || 0) / 1024 / 1024)}MB)`
                        );
                    })
                    .catch((e) => {
                        logger.warn('[field-completion] Startup cleanup:', e.message);
                    });
            });
        } catch (err) {
            logger.error('Error starting field-completion cleanup:', err);
        }

        try {
            const { closeStaleSqliteRadacctOpenSessions } = require('./config/radiusMysqlAccounting');
            setImmediate(() => {
                closeStaleSqliteRadacctOpenSessions().catch((e) => {
                    logger.warn('[RADIUS-ACCT] Startup close stale SQLite radacct:', e.message);
                });
            });
        } catch (err) {
            logger.warn('[RADIUS-ACCT] Startup maintenance skip:', err.message);
        }

        try {
            const { initializeLicense } = require('./config/licenseManager');
            initializeLicense().then(() => {
                logger.info('License system initialized');
            }).catch((err) => {
                logger.error('Error initializing License system:', err);
            });
        } catch (err) {
            logger.error('Error loading License Manager:', err);
        }
    };

    (async () => {
        try {
            const skipBaileysAutoconnect =
                String(process.env.SKIP_BAILEYS_AUTOCONNECT || '').trim() === '1' ||
                String(process.env.SKIP_BAILEYS_AUTOCONNECT || '').toLowerCase() === 'true';

            const registry = require('./config/baileys-session-registry');
            const mig = registry.migrateLegacyOwnerIfNeeded();
            if (mig.migrated) {
                logger.info(`✅ Baileys session migrated → tenant-${mig.tenantId} (${mig.sessionDir})`);
            } else if (mig.tenantId) {
                logger.info(`ℹ️ Baileys migrate skip: ${mig.reason} (tenant-${mig.tenantId})`);
            }

            const tenantIds = await listBaileysTenantIds();
            const needLegacyBot = useEnhancedPppoeMonitor || isBaileysEnabled();
            const legacyHasCreds = registry.hasCreds(null);

            if (skipBaileysAutoconnect) {
                logger.warn('⏸️ SKIP_BAILEYS_AUTOCONNECT=1 — QR mass off; reconnect creds via allow-list/all');
                const allow = String(process.env.BAILEYS_ALLOW_TENANT_IDS || '').trim();
                const allowAll = allow === '*' || allow.toLowerCase() === 'all';
                let only = [];
                if (allowAll) {
                    only = (tenantIds || []).filter((id) => registry.hasCreds(id));
                    logger.info(`📱 Baileys allow=all → stagger ${only.length} tenant ber-creds`);
                } else if (allow) {
                    only = allow.split(/[\s,]+/).map((s) => parseInt(s, 10)).filter((n) => Number.isFinite(n) && n > 0);
                    logger.info(`📱 Baileys allow-list: ${only.join(',')}`);
                }
                if (only.length > 0) {
                    await registry.startTenantsWithExistingCreds(only, 25000);
                }
                // Tenant prioritas tanpa creds (mis. skynet): buka 1 QR saja agar bisa di-scan.
                const forceQrRaw = String(process.env.BAILEYS_FORCE_QR_TENANT_IDS || '').trim();
                if (forceQrRaw) {
                    const forceQrIds = forceQrRaw
                        .split(/[\s,]+/)
                        .map((s) => parseInt(s, 10))
                        .filter((n) => Number.isFinite(n) && n > 0 && !registry.hasCreds(n));
                    if (forceQrIds.length > 0) {
                        logger.info(`📱 Baileys FORCE_QR tenants (tanpa creds): ${forceQrIds.join(',')}`);
                        let qrDelay = Math.max(5000, (only.length || 0) * 5000);
                        for (const id of forceQrIds) {
                            const wait = qrDelay;
                            qrDelay += 20000;
                            setTimeout(() => {
                                registry.connect(id, { force: true }).catch((err) => {
                                    logger.warn(`⚠️ Force QR tenant-${id}: ${err.message}`);
                                });
                            }, wait);
                        }
                    }
                }
            } else {
                if (needLegacyBot && legacyHasCreds) {
                    logger.info('📱 Connecting legacy Baileys session for bot/monitors...');
                    try {
                        const sock = await whatsapp.connectToWhatsApp(null);
                        wireLegacyBotSock(sock);
                    } catch (err) {
                        logger.error('Error connecting legacy WhatsApp:', err);
                    }
                } else if (needLegacyBot && !legacyHasCreds) {
                    logger.info('ℹ️ Legacy Baileys bot session kosong — bot inbound menunggu sesi legacy atau fase-2 tenant sock');
                }

                if (tenantIds.length > 0) {
                    logger.info(`📱 Stagger Baileys connect untuk ${tenantIds.length} tenant (yang sudah punya creds)`);
                    // 20s stagger: lebih aman di multi-tenant daripada 12s default lama
                    await registry.startTenantsWithExistingCreds(tenantIds, 20000);
                } else if (!(await anyTenantUsesBaileys()) && !needLegacyBot) {
                    logger.info('🚫 Tidak ada Baileys tenant/global — skip Baileys connection');
                }
            }
        } catch (err) {
            logger.error('Error deciding/starting Baileys multi-tenant:', err);
        } finally {
            runPostWhatsAppInits();
        }
    })();

    // Jalankan monitor legacy hanya saat monitor PPPoE baru tidak aktif, agar tidak ada polling MikroTik ganda.
    const skipPppoeBoot =
        String(process.env.SKIP_PPPOE_MONITORS || '').trim() === '1' ||
        String(process.env.SKIP_PPPOE_MONITORS || '').toLowerCase() === 'true';
    if (hasMikrotikSettings && !useEnhancedPppoeMonitor && !skipPppoeBoot) {
        monitorPPPoEConnections().catch(err => {
            logger.error('Error starting legacy PPPoE monitoring:', err);
        });
    } else if (skipPppoeBoot) {
        logger.warn('⏸️ SKIP_PPPOE_MONITORS=1 — legacy PPPoE monitor tidak dijalankan saat boot');
    }
} catch (error) {
    logger.error('Error initializing services:', error);
}

// Tambahkan delay yang lebih lama untuk reconnect WhatsApp
const RECONNECT_DELAY = 30000; // 30 detik

// Fungsi: kill proses yang memakai port tertentu (Windows & Linux)
function killProcessOnPort(port) {
    return new Promise((resolve) => {
        const { exec } = require('child_process');
        const isWin = process.platform === 'win32';

        if (isWin) {
            // Windows: netstat → ambil PID → taskkill
            exec(`netstat -ano | findstr :${port}`, (err, stdout) => {
                if (err || !stdout) return resolve(false);
                const lines = stdout.trim().split('\n');
                const pids = new Set();
                lines.forEach(line => {
                    // Hanya ambil baris dengan state LISTENING atau tanpa state (kadang berbeda format)
                    const parts = line.trim().split(/\s+/);
                    const pid = parts[parts.length - 1];
                    if (pid && /^\d+$/.test(pid) && pid !== '0') pids.add(pid);
                });
                if (pids.size === 0) return resolve(false);
                let killed = 0;
                pids.forEach(pid => {
                    // Jangan bunuh diri sendiri
                    if (pid === String(process.pid)) { killed++; if (killed === pids.size) resolve(true); return; }
                    exec(`taskkill /PID ${pid} /F`, () => {
                        killed++;
                        if (killed === pids.size) resolve(true);
                    });
                });
            });
        } else {
            // Linux / macOS: fuser
            exec(`fuser -k ${port}/tcp`, (err) => {
                resolve(!err);
            });
        }
    });
}

// Guard: pastikan startServer hanya dipanggil sekali
let _serverStarted = false;

// Fungsi untuk memulai server — dengan auto-kill & retry saat port bentrok
function startServer(portToUse) {
    // Singleton guard — cegah double start
    if (_serverStarted) {
        logger.warn('[BOOTSTRAP] startServer() dipanggil lebih dari sekali — diabaikan.');
        return;
    }
    _serverStarted = true;

    const port = parseInt(portToUse);
    if (isNaN(port) || port < 1 || port > 65535) {
        logger.error(`Port tidak valid: ${portToUse}`);
        return; // jangan exit — biarkan nodemon restart
    }

    logger.info(`Memulai server pada port yang dikonfigurasi: ${port}`);

    // Coba listen, dengan retry setelah kill proses lama
    function doListen(isRetry) {
        try {
            const listenHost = process.env.LISTEN_HOST || '0.0.0.0';
            const server = app.listen(port, listenHost, () => {
                logger.info(`✅ Server berhasil berjalan pada port ${port}`);
                logger.info(`🌐 Akses lokal: http://localhost:${port}`);
                logger.info(`Environment: ${process.env.NODE_ENV || 'development'}`);
            }).on('error', async (err) => {
                if (err.code === 'EADDRINUSE') {
                    if (!isRetry) {
                        logger.warn(`⚠️  Port ${port} terpakai — mencoba membersihkan proses lama...`);
                        const killed = await killProcessOnPort(port);
                        if (killed) {
                            logger.info(`🔪 Proses pada port ${port} dihentikan. Mencoba ulang dalam 3 detik...`);
                        } else {
                            logger.warn(`⚠️  Tidak ada proses yang bisa dihentikan. Menunggu 3 detik lalu coba ulang...`);
                        }
                        // Tunggu lebih lama agar TIME_WAIT dari OS clear
                        setTimeout(() => doListen(true), 3000);
                    } else {
                        // Retry kedua juga gagal — LOG saja, jangan exit
                        // nodemon akan restart otomatis saat ada perubahan file
                        logger.error(`❌ Port ${port} masih terpakai setelah 2 percobaan.`);
                        logger.error(`💡 Jalankan di terminal: Stop-Process -Name node -Force`);
                        logger.error(`💡 Lalu simpan semua file untuk trigger nodemon restart.`);
                        // Reset guard agar bisa dicoba lagi jika diperlukan
                        _serverStarted = false;
                    }
                } else {
                    // Error selain EADDRINUSE — log saja
                    logger.error('❌ Error starting server:', err.message);
                    _serverStarted = false;
                }
            });
        } catch (error) {
            logger.error(`❌ Terjadi kesalahan saat memulai server:`, error.message);
            _serverStarted = false;
        }
    }

    doListen(false);
}

// Mulai server dengan prioritas: Environment Variable > settings.json > Default 4555
const port = process.env.PORT || getSetting('server_port', 4555);
logger.info(`Attempting to start server on port: ${port} (Source: ${process.env.PORT ? 'Environment' : 'Settings'})`);
// API_URL di .env (untuk mobile) TIDAK mengikat port Node — hindari salah buka di browser
if (!process.env.PORT && process.env.API_URL) {
    try {
        const raw = String(process.env.API_URL).trim().replace(/\/+$/, '');
        const u = new URL(raw.startsWith('http') ? raw : `http://${raw}`);
        const apiPort = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80);
        const listen = parseInt(port, 10);
        if (apiPort && !Number.isNaN(listen) && apiPort !== listen) {
            logger.warn(
                `[WEB] API_URL memakai port ${apiPort}, tetapi server listen di ${listen}. ` +
                `Tambahkan PORT=${apiPort} di .env (atau buka http://<host>:${listen}) agar web bisa diakses.`
            );
        }
    } catch (_) { /* abaikan URL rusak */ }
}
try {
  const { getPublicAppBaseUrl } = require('./config/public-endpoint');
  logger.info(`Public base URL (Android / link): ${getPublicAppBaseUrl()} — atur di .env (lihat .env.example)`);
} catch (e) {
  logger.warn('Public endpoint config log skipped:', e.message);
}

// Initialize Kalimasada SaaS platform (tenants, super admin, tenant_id columns)
tenantStore.initPlatform().catch((err) => {
    logger.error('[platform] initPlatform failed:', err.message);
});

installSecurityErrorHandler(app);

// Mulai server dengan port dari konfigurasi
console.log(`🚀 [BOOTSTRAP] Final port selected: ${port}`);
startServer(port);

// Portal isolir khusus untuk walled garden Mikrotik.
// Jalur ini hanya menyajikan halaman isolir dan aset publik agar bisa dibuka di port 8899.
function startIsolirPortal(portToUse) {
    const isolirPort = parseInt(portToUse, 10);
    const mainPort = parseInt(port, 10);
    if (!isolirPort || Number.isNaN(isolirPort) || isolirPort < 1 || isolirPort > 65535) {
        logger.warn(`[ISOLIR] Port isolir tidak valid: ${portToUse}`);
        return;
    }
    if (isolirPort === mainPort) {
        logger.info(`[ISOLIR] Port isolir sama dengan port utama (${isolirPort}), memakai route /isolir di app utama.`);
        try {
            const { captiveProbeMiddleware, startIsolirDnsServer } = require('./config/isolirCaptivePortal');
            const { resolveBillingServerIp } = require('./config/mikrotikIsolirWalledGarden');
            app.use(captiveProbeMiddleware);
            let sinkholeIp = String(require('./config/settingsManager').getSetting('server_host', '103.132.40.78') || '103.132.40.78');
            if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(sinkholeIp)) sinkholeIp = '103.132.40.78';
            resolveBillingServerIp().then((ip) => { if (ip) sinkholeIp = ip; }).catch(() => {});
            // Hanya SKIP_ISOLIR_DNS — bisa di-on mipil tanpa menghidupkan monitor PPPoE.
            if (String(process.env.SKIP_ISOLIR_DNS || '').trim() === '1') {
                logger.warn('[BOOT] SKIP_ISOLIR_DNS=1 — DNS isolir sinkhole tidak di-start');
            } else {
                startIsolirDnsServer(() => sinkholeIp);
            }
        } catch (e) {
            logger.warn(`[ISOLIR] Captive/DNS pada port utama: ${e.message}`);
        }
        return;
    }

    const isolirApp = express();
    isolirApp.set('view engine', 'ejs');
    isolirApp.set('views', path.join(__dirname, 'views'));
    isolirApp.disable('x-powered-by');
    isolirApp.set('etag', false);
    isolirApp.use(express.urlencoded({ extended: true, limit: '1mb' }));
    isolirApp.use(express.json({ limit: '1mb' }));
    const {
        captiveProbeMiddleware,
        isolirNoCacheMiddleware,
        rootTrampolineMiddleware,
        startIsolirDnsServer
    } = require('./config/isolirCaptivePortal');
    const { resolveBillingServerIp } = require('./config/mikrotikIsolirWalledGarden');
    isolirApp.use(isolirNoCacheMiddleware);
    isolirApp.use(captiveProbeMiddleware);
    isolirApp.use(rootTrampolineMiddleware);
    isolirApp.use(express.static(path.join(__dirname, 'public'), {
        maxAge: 0,
        etag: false,
        lastModified: false
    }));
    isolirApp.get(['/isolir', '/isolir/'], renderIsolirPage);
    isolirApp.get(['/isolir/t/:tenantId', '/isolir/tenant/:tenantId', '/t/:tenantId'], renderIsolirPage);
    isolirApp.get('*', renderIsolirPage);

    const isolirListenHost = process.env.LISTEN_HOST || '0.0.0.0';
    isolirApp.listen(isolirPort, isolirListenHost, () => {
        logger.info(`✅ Portal isolir aktif di http://0.0.0.0:${isolirPort}/isolir`);
    }).on('error', (err) => {
        logger.warn(`[ISOLIR] Gagal membuka port ${isolirPort}: ${err.message}`);
    });

    let sinkholeIp = String(require('./config/settingsManager').getSetting('server_host', '103.132.40.78') || '103.132.40.78');
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(sinkholeIp)) sinkholeIp = '103.132.40.78';
    resolveBillingServerIp().then((ip) => {
        if (ip) sinkholeIp = ip;
    }).catch(() => {});
    setInterval(() => {
        resolveBillingServerIp().then((ip) => {
            if (ip) sinkholeIp = ip;
        }).catch(() => {});
    }, 60000);
    if (String(process.env.SKIP_ISOLIR_DNS || '').trim() === '1') {
        logger.warn('[BOOT] SKIP_ISOLIR_DNS=1 — DNS isolir sinkhole tidak di-start');
    } else {
        startIsolirDnsServer(() => sinkholeIp);
    }
}

const isolirPort = process.env.ISOLIR_PORT || getSetting('isolir_page_port', 8899);
startIsolirPortal(isolirPort);

// Auto setup GenieACS DNS untuk development (DISABLED - menggunakan web interface)
// setTimeout(async () => {
//     try {
//         logger.info('🚀 Memulai auto setup GenieACS DNS untuk development...');
//         const result = await autoGenieACSSetup.runAutoSetup();
//         
//         if (result.success) {
//             logger.info('✅ Auto GenieACS DNS setup berhasil');
//             if (result.data) {
//                 logger.info(`📋 IP Server: ${result.data.serverIP}`);
//                 logger.info(`📋 GenieACS URL: ${result.data.genieacsUrl}`);
//                 logger.info(`📋 Script Mikrotik: ${result.data.mikrotikScript}`);
//             }
//         } else {
//             logger.warn(`⚠️  Auto GenieACS DNS setup: ${result.message}`);
//         }
//     } catch (error) {
//         logger.error('❌ Error dalam auto GenieACS DNS setup:', error);
//     }
// }, 15000); // Delay 15 detik setelah server start

// Tambahkan perintah untuk menambahkan nomor pelanggan ke tag GenieACS
const { addCustomerTag } = require('./config/customerTag');

// Export app untuk testing
module.exports = app;

