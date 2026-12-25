const express = require('express');
const router = express.Router();
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const billingManager = require('../config/billing');
const { tenantIdForInsert, tenantSqlFromRequest } = require('../config/platform/tenantSqlHelpers');
const { attachTenantAppSettings } = require('../config/platform/tenantAppSettings');
const { adminAuth } = require('./adminAuth');
const { getLocalTimestamp } = require('../config/settingsManager');
const logger = require('../config/logger');
const {
    migrateInstallationJobsJobNumberUniqueAsync
} = require('../utils/migrateInstallationJobsJobNumberUnique');

function tAnd(alias = '') {
    const t = billingManager._tenantWhere(alias);
    if (!t.sql) return '';
    const col = alias ? `${alias}.tenant_id` : 'tenant_id';
    return ` AND ${col} = ${parseInt(t.params[0], 10)}`;
}
function tWhere(alias = '') {
    const t = billingManager._tenantWhere(alias);
    if (!t.sql) return '';
    const col = alias ? `${alias}.tenant_id` : 'tenant_id';
    return ` WHERE ${col} = ${parseInt(t.params[0], 10)}`;
}
function tCond(alias = '') {
    const s = tAnd(alias);
    return s ? s.replace(/^ AND /, '') : '';
}

router.use(attachTenantAppSettings);

// Database connection
const dbPath = path.join(__dirname, '../data/billing.db');
const db = new sqlite3.Database(dbPath);

const installationJobTableDdl = [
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
    `CREATE TABLE IF NOT EXISTS installation_job_equipment (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id INTEGER NOT NULL,
        equipment_name VARCHAR(255) NOT NULL,
        quantity INTEGER DEFAULT 1,
        serial_number VARCHAR(100),
        status VARCHAR(50) DEFAULT 'prepared',
        notes TEXT,
        created_at DATETIME DEFAULT (datetime('now','localtime')),
        FOREIGN KEY (job_id) REFERENCES installation_jobs(id)
    )`
];
const installationJobSchemaAlters = [
    'ALTER TABLE installation_jobs ADD COLUMN assigned_at DATETIME',
    'ALTER TABLE installation_jobs ADD COLUMN customer_id INTEGER',
    'ALTER TABLE installation_jobs ADD COLUMN work_started_at DATETIME',
    'ALTER TABLE installation_jobs ADD COLUMN work_duration_seconds INTEGER',
    'ALTER TABLE installation_jobs ADD COLUMN tech_completion_latitude REAL',
    'ALTER TABLE installation_jobs ADD COLUMN tech_completion_longitude REAL',
    'ALTER TABLE installation_jobs ADD COLUMN install_cable_length_m REAL',
    'ALTER TABLE installation_jobs ADD COLUMN install_ont_sticker_photo_path TEXT'
];
db.serialize(() => {
    for (const sql of installationJobTableDdl) {
        db.run(sql, (err) => {
            if (err) logger.warn('[admin-install-jobs] create table:', err.message);
        });
    }
    for (const sql of installationJobSchemaAlters) {
        db.run(sql, (err) => {
            if (err && !/duplicate column/i.test(String(err.message))) {
                logger.warn('[admin-install-jobs] schema:', err.message);
            }
        });
    }
    db.run(
        `UPDATE installation_jobs SET assigned_at = (
            SELECT MIN(h.created_at) FROM installation_job_status_history h
            WHERE h.job_id = installation_jobs.id AND LOWER(TRIM(h.new_status)) = 'assigned'
        )
        WHERE assigned_at IS NULL
        AND assigned_technician_id IS NOT NULL`,
        (err) => {
            if (err) logger.warn('[admin-install-jobs] backfill assigned_at:', err.message);
        }
    );
    db.run(
        `ALTER TABLE installation_jobs ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1`,
        (err) => {
            if (err && !/duplicate column/i.test(String(err.message))) {
                logger.warn('[admin-install-jobs] tenant_id column:', err.message);
            }
            // Setelah kolom tenant_id tersedia: lepas UNIQUE(job_number) global
            migrateInstallationJobsJobNumberUniqueAsync(db);
        }
    );
});

// Billing manager untuk akses data packages dan technicians
const {
    extractTechnicianInstallCompletion,
    stripTechnicianInstallCompletionNotes
} = require('../config/installationJobHelpers');

const MONTH_NAMES_ID = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
];
const WEEKDAY_NAMES_ID = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'];
const JOB_PERIOD_EXPR = "COALESCE(ij.installation_date, ij.created_at)";

function jakartaNowParts() {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Jakarta',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).formatToParts(new Date());
    const map = {};
    for (const p of parts) {
        if (p.type !== 'literal') map[p.type] = p.value;
    }
    return {
        year: parseInt(map.year, 10),
        month: parseInt(map.month, 10),
        day: parseInt(map.day, 10),
        stamp: `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second}`
    };
}

function parseDashboardPeriod(query) {
    const now = jakartaNowParts();
    let year = parseInt(query && query.year, 10);
    let month = parseInt(query && query.month, 10);
    if (!Number.isFinite(year) || year < 2000 || year > 2100) year = now.year;
    if (!Number.isFinite(month) || month < 1 || month > 12) month = now.month;
    const daysInMonth = new Date(year, month, 0).getDate();
    let day = parseInt(query && query.day, 10);
    if (!Number.isFinite(day) || day < 1 || day > daysInMonth) day = null;
    let prevMonth = month - 1;
    let prevYear = year;
    if (prevMonth < 1) {
        prevMonth = 12;
        prevYear -= 1;
    }
    let nextMonth = month + 1;
    let nextYear = year;
    if (nextMonth > 12) {
        nextMonth = 1;
        nextYear += 1;
    }
    return {
        year,
        month,
        day,
        monthPad: String(month).padStart(2, '0'),
        daysInMonth,
        prevMonth,
        prevYear,
        nextMonth,
        nextYear,
        now,
        isCurrentMonth: year === now.year && month === now.month
    };
}

function countUnreadInstallProgress(tenantAndSql, seenAt) {
    return new Promise((resolve) => {
        const since = seenAt || (() => {
            const d = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
            return getLocalTimestamp(d);
        })();
        db.get(
            `
            SELECT COUNT(DISTINCT h.job_id) AS n
            FROM installation_job_status_history h
            INNER JOIN installation_jobs ij ON ij.id = h.job_id
            WHERE LOWER(TRIM(COALESCE(h.changed_by_type,''))) IN ('technician', 'area_manager')
              AND datetime(h.created_at) > datetime(?)
              ${tenantAndSql || ''}
            `,
            [since],
            (err, row) => {
                if (err) {
                    logger.warn('[admin-install-jobs] unread progress:', err.message);
                    return resolve(0);
                }
                resolve(Number(row && row.n) || 0);
            }
        );
    });
}

function dbAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
}

function dbGet(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });
}

/**
 * Badge count progress instalasi (update dari teknisi yang belum dilihat admin).
 */
router.get('/progress-badge', adminAuth, async (req, res) => {
    if (String(process.env.SKIP_SIDEBAR_BADGES || '').trim() === '1') {
        return res.json({ success: true, count: 0, paused: true });
    }
    try {
        const t = tenantSqlFromRequest(req);
        const count = await countUnreadInstallProgress(t.and('ij'), req.session.installationsProgressSeenAt);
        res.json({ success: true, count });
    } catch (error) {
        logger.warn('[admin-install-jobs] progress-badge:', error.message);
        res.json({ success: true, count: 0 });
    }
});

/**
 * Dashboard bulanan jadwal instalasi
 */
router.get('/', adminAuth, attachTenantAppSettings, async (req, res) => {
    try {
        const t = tenantSqlFromRequest(req);
        const period = parseDashboardPeriod(req.query);
        const page = parseInt(req.query.page, 10) || 1;
        const limit = 20;
        const offset = (page - 1) * limit;
        const search = req.query.search || '';
        const status = req.query.status || '';
        const technician = req.query.technician || '';

        const periodSql = `strftime('%Y', ${JOB_PERIOD_EXPR}) = ? AND strftime('%m', ${JOB_PERIOD_EXPR}) = ?`;
        const periodParams = [String(period.year), period.monthPad];

        const monthConditions = [];
        const monthParams = [];
        const tenantCond = t.cond('ij');
        if (tenantCond) monthConditions.push(tenantCond);
        monthConditions.push(periodSql);
        monthParams.push(...periodParams);

        const listConditions = [...monthConditions];
        const listParams = [...monthParams];

        if (period.day) {
            listConditions.push(`CAST(strftime('%d', ${JOB_PERIOD_EXPR}) AS INTEGER) = ?`);
            listParams.push(period.day);
        }

        if (search) {
            listConditions.push('(ij.job_number LIKE ? OR ij.customer_name LIKE ? OR ij.customer_phone LIKE ?)');
            listParams.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }

        if (status && status !== 'all') {
            listConditions.push('ij.status = ?');
            listParams.push(status);
        }

        if (technician && technician !== 'all') {
            listConditions.push('ij.assigned_technician_id = ?');
            listParams.push(technician);
        }

        // Manager Area: hanya job pelanggan di wilayah yang ditugaskan
        if (req.isAreaManager || (req.session && req.session.isAreaManager)) {
            const areaIds = req.areaManagerAreaIds || [];
            const areaScope = billingManager._sqlCustomerInAreaIds('c', areaIds);
            listConditions.push(
                `(ij.customer_id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM customers c WHERE c.id = ij.customer_id AND ${areaScope.clause}
                ))`
            );
            listParams.push(...areaScope.params);
            monthConditions.push(
                `(ij.customer_id IS NOT NULL AND EXISTS (
                    SELECT 1 FROM customers c WHERE c.id = ij.customer_id AND ${areaScope.clause}
                ))`
            );
            monthParams.push(...areaScope.params);
        }

        const monthWhere = monthConditions.length ? 'WHERE ' + monthConditions.join(' AND ') : '';
        const listWhere = listConditions.length ? 'WHERE ' + listConditions.join(' AND ') : '';

        const installationJobs = await dbAll(
            `
            SELECT ij.*,
                   p.name as package_name,
                   tech.name as technician_name
            FROM installation_jobs ij
            LEFT JOIN packages p ON ij.package_id = p.id AND p.tenant_id = ij.tenant_id
            LEFT JOIN technicians tech ON ij.assigned_technician_id = tech.id
            ${listWhere}
            ORDER BY COALESCE(ij.installation_date, ij.created_at) ASC, ij.created_at ASC
            LIMIT ? OFFSET ?
            `,
            [...listParams, limit, offset]
        );

        const totalRow = await dbGet(
            `SELECT COUNT(*) as count FROM installation_jobs ij ${listWhere}`,
            listParams
        );
        const totalJobs = Number(totalRow && totalRow.count) || 0;
        const totalPages = Math.max(1, Math.ceil(totalJobs / limit));

        const technicians = await dbAll(
            `SELECT id, name, phone FROM technicians WHERE is_active = 1${t.and('')} ORDER BY name`
        );

        const monthStatusRows = await dbAll(
            `SELECT LOWER(TRIM(COALESCE(ij.status,''))) AS status, COUNT(*) AS count
             FROM installation_jobs ij
             ${monthWhere}
             GROUP BY LOWER(TRIM(COALESCE(ij.status,'')))`,
            monthParams
        );

        const stats = {
            total: 0,
            scheduled: 0,
            assigned: 0,
            in_progress: 0,
            completed: 0,
            cancelled: 0
        };
        monthStatusRows.forEach((row) => {
            const key = String(row.status || '');
            const n = Number(row.count) || 0;
            stats.total += n;
            if (Object.prototype.hasOwnProperty.call(stats, key)) {
                stats[key] = n;
            }
        });
        const activeJobs = stats.scheduled + stats.assigned + stats.in_progress;
        const completionRate = stats.total > 0 ? Math.round((stats.completed / stats.total) * 100) : 0;

        const dailyRows = await dbAll(
            `SELECT CAST(strftime('%d', ${JOB_PERIOD_EXPR}) AS INTEGER) AS day,
                    LOWER(TRIM(COALESCE(ij.status,''))) AS status,
                    COUNT(*) AS count
             FROM installation_jobs ij
             ${monthWhere}
             GROUP BY day, LOWER(TRIM(COALESCE(ij.status,'')))`,
            monthParams
        );

        const dailyMap = {};
        for (let d = 1; d <= period.daysInMonth; d++) {
            dailyMap[d] = { day: d, total: 0, scheduled: 0, assigned: 0, in_progress: 0, completed: 0, cancelled: 0 };
        }
        dailyRows.forEach((row) => {
            const d = Number(row.day);
            if (!dailyMap[d]) return;
            const n = Number(row.count) || 0;
            dailyMap[d].total += n;
            const st = String(row.status || '');
            if (Object.prototype.hasOwnProperty.call(dailyMap[d], st)) {
                dailyMap[d][st] += n;
            }
        });

        const jsDow = new Date(period.year, period.month - 1, 1).getDay();
        const mondayOffset = (jsDow + 6) % 7;
        const calendarCells = [];
        for (let i = 0; i < mondayOffset; i++) calendarCells.push(null);
        for (let d = 1; d <= period.daysInMonth; d++) calendarCells.push(dailyMap[d]);
        while (calendarCells.length % 7 !== 0) calendarCells.push(null);

        const seenAt = req.session.installationsProgressSeenAt || null;
        let recentProgress = [];
        try {
            recentProgress = await dbAll(
                `
                SELECT h.id, h.job_id, h.old_status, h.new_status, h.notes, h.created_at, h.changed_by_id,
                       ij.job_number, ij.customer_name, ij.status AS job_status,
                       CASE WHEN LOWER(TRIM(COALESCE(h.changed_by_type,''))) = 'area_manager'
                            THEN 'Manager Area ' || COALESCE(am.name, '')
                            ELSE tech.name
                       END AS technician_name
                FROM installation_job_status_history h
                INNER JOIN installation_jobs ij ON ij.id = h.job_id
                LEFT JOIN technicians tech ON tech.id = h.changed_by_id
                    AND LOWER(TRIM(COALESCE(h.changed_by_type,''))) = 'technician'
                LEFT JOIN area_managers am ON am.id = h.changed_by_id
                    AND LOWER(TRIM(COALESCE(h.changed_by_type,''))) = 'area_manager'
                WHERE LOWER(TRIM(COALESCE(h.changed_by_type,''))) IN ('technician', 'area_manager')
                  ${t.and('ij')}
                  AND strftime('%Y', h.created_at) = ?
                  AND strftime('%m', h.created_at) = ?
                ORDER BY datetime(h.created_at) DESC
                LIMIT 12
                `,
                [...periodParams]
            );
        } catch (histErr) {
            logger.warn('[admin-install-jobs] recent progress:', histErr.message);
            recentProgress = [];
        }

        const unreadJobIdSet = new Set();
        recentProgress = recentProgress.map((row) => {
            const isUnread = !seenAt || String(row.created_at || '') > String(seenAt);
            if (isUnread) unreadJobIdSet.add(Number(row.job_id));
            return { ...row, is_unread: isUnread };
        });

        try {
            const extraUnread = await dbAll(
                `
                SELECT DISTINCT h.job_id
                FROM installation_job_status_history h
                INNER JOIN installation_jobs ij ON ij.id = h.job_id
                WHERE LOWER(TRIM(COALESCE(h.changed_by_type,''))) IN ('technician', 'area_manager')
                  AND datetime(h.created_at) > datetime(?)
                  ${t.and('ij')}
                `,
                [seenAt || getLocalTimestamp(new Date(Date.now() - 14 * 24 * 60 * 60 * 1000))]
            );
            extraUnread.forEach((r) => unreadJobIdSet.add(Number(r.job_id)));
        } catch (_) {}

        const unreadJobIds = Array.from(unreadJobIdSet).filter((id) => Number.isFinite(id));
        req.session.installationsProgressSeenAt = jakartaNowParts().stamp;

        const yearOptions = [];
        const yEnd = Math.max(period.now.year + 1, period.year);
        const yStart = Math.min(period.now.year - 4, period.year);
        for (let y = yStart; y <= yEnd; y++) yearOptions.push(y);

        res.render('admin/installation-jobs', {
            title: 'Dashboard Instalasi Bulanan',
            installationJobs,
            technicians,
            stats,
            completionRate,
            activeJobs,
            calendarCells,
            weekdayNames: WEEKDAY_NAMES_ID,
            recentProgress,
            unreadJobIds,
            pagination: {
                currentPage: page,
                totalPages,
                totalJobs,
                hasNext: page < totalPages,
                hasPrev: page > 1
            },
            search,
            status,
            selectedTechnician: technician,
            selectedMonth: period.month,
            selectedYear: period.year,
            selectedDay: period.day,
            monthNames: MONTH_NAMES_ID,
            yearOptions,
            period,
            settings: {
                logo_filename: req.appSettings?.logoFilename || 'logo.png',
                company_header: req.appSettings?.companyHeader || ''
            },
            versionInfo: {
                version: '1.0.0',
                buildNumber: '001',
                versionDate: '2024-01-01',
                companyHeader: req.appSettings?.companyHeader || ''
            },
            versionBadge: {
                class: 'badge-primary',
                text: 'v1.0.0'
            }
        });

    } catch (error) {
        logger.error('Error loading installation jobs:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * Create New Installation Job - Form page
 */
router.get('/create', adminAuth, async (req, res) => {
    try {
        // Get packages untuk dropdown
        const packages = await billingManager.getPackages();
        
        // Get technicians untuk assignment
        const technicians = await new Promise((resolve, reject) => {
            db.all(`SELECT id, name, phone FROM technicians WHERE is_active = 1${tAnd('')} ORDER BY name`, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });

        const prefillCustomer = req.session.prefillInstallationCustomer || null;
        if (prefillCustomer) {
            delete req.session.prefillInstallationCustomer;
        }

        res.render('admin/installation-job-form', {
            title: 'Buat Jadwal Instalasi Baru',
            packages,
            technicians,
            job: null, // null for create mode
            prefillCustomer,
            settings: {
                logo_filename: req.appSettings?.logoFilename || 'logo.png',
                company_header: req.appSettings?.companyHeader || ''
            },
            versionInfo: {
                version: '1.0.0',
                buildNumber: '001',
                versionDate: '2024-01-01',
                companyHeader: req.appSettings?.companyHeader || ''
            },
            versionBadge: {
                class: 'badge-primary',
                text: 'v1.0.0'
            }
        });

    } catch (error) {
        logger.error('Error loading create installation job form:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * Create Installation Job - POST handler
 */
router.post('/create', adminAuth, async (req, res) => {
    try {
        const {
            customer_id,
            customer_name: raw_customer_name,
            customer_phone: raw_customer_phone,
            customer_address: raw_customer_address,
            customer_pppoe_username,
            customer_pppoe_password,
            newCustomerName,
            newCustomerPhone,
            newCustomerAddress,
            package_id, installation_date, installation_time,
            assigned_technician_id, priority, notes, equipment_needed,
            estimated_duration, customer_latitude, customer_longitude
        } = req.body;

        // Ambil data customer: jika customer_id ada, load dari DB; jika tidak, gunakan input baru
        let customer_name = raw_customer_name || newCustomerName;
        let customer_phone = raw_customer_phone || newCustomerPhone;
        let customer_address = raw_customer_address || newCustomerAddress;

        if (customer_id) {
            const existingCustomer = await new Promise((resolve, reject) => {
                db.get('SELECT id, name, phone, address FROM customers WHERE id = ?' + tAnd(''), [customer_id], (err, row) => {
                    if (err) reject(err); else resolve(row);
                });
            });
            if (!existingCustomer) {
                return res.status(400).json({ success: false, message: 'Customer tidak ditemukan' });
            }
            customer_name = existingCustomer.name;
            customer_phone = existingCustomer.phone;
            customer_address = existingCustomer.address;
        }

        // Validation minimal: harus ada paket dan data customer
        if (!package_id || !customer_name || !customer_phone || !customer_address) {
            return res.status(400).json({
                success: false,
                message: 'Paket dan data customer (nama, telepon, alamat) wajib diisi'
            });
        }

        const custIdForJob = customer_id ? parseInt(customer_id, 10) : null;
        if (!Number.isFinite(custIdForJob) || custIdForJob <= 0) {
            return res.status(400).json({
                success: false,
                message:
                    'Wajib memilih pelanggan terdaftar dari pencarian (ID pelanggan harus tercantum pada job) agar username/password PPPoE di aplikasi teknisi sesuai data pelanggan.'
            });
        }

        // Nomor job: PSB-{TANGGAL}{NOMOR URUT} — tanggal YYYYMMDD zona waktu aplikasi, urut 3 digit per hari (contoh PSB-20260502001)
        // Unik per tenant (UNIQUE(tenant_id, job_number)); retry jika race/unique conflict.
        const localTs = getLocalTimestamp();
        const ymd = localTs.slice(0, 10).replace(/-/g, '');
        const psbPrefix = `PSB-${ymd}`;
        const initialStatus = assigned_technician_id ? 'assigned' : 'scheduled';
        const defaultDate = localTs.slice(0, 10);
        const defaultTime = localTs.slice(11, 16);
        const safeInstallationDate = installation_date || defaultDate;
        const safeInstallationTime = installation_time || defaultTime;
        const assignedAtOnCreate = assigned_technician_id ? getLocalTimestamp() : null;
        const insertTenantId = tenantIdForInsert();

        async function nextPsbJobNumber() {
            const lastJobNumber = await new Promise((resolve, reject) => {
                db.get(
                    'SELECT job_number FROM installation_jobs WHERE job_number LIKE ?' + tAnd('') + ' ORDER BY job_number DESC LIMIT 1',
                    [`${psbPrefix}%`],
                    (err, row) => {
                        if (err) reject(err);
                        else resolve(row ? row.job_number : null);
                    }
                );
            });
            let jobCounter = 1;
            if (lastJobNumber && String(lastJobNumber).startsWith(psbPrefix)) {
                const suffix = String(lastJobNumber).slice(psbPrefix.length);
                const lastCounter = parseInt(suffix, 10);
                if (Number.isFinite(lastCounter) && lastCounter >= 0) {
                    jobCounter = lastCounter + 1;
                }
            }
            return `${psbPrefix}${String(jobCounter).padStart(3, '0')}`;
        }

        let jobNumber = null;
        let jobId = null;
        const insertQuery = `
            INSERT INTO installation_jobs (
                job_number, customer_name, customer_phone, customer_address,
                customer_id,
                package_id, installation_date, installation_time, assigned_technician_id,
                status, priority, notes, equipment_needed, estimated_duration,
                customer_latitude, customer_longitude, created_by_admin_id,
                assigned_at, tenant_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        for (let attempt = 0; attempt < 8; attempt++) {
            jobNumber = await nextPsbJobNumber();
            try {
                jobId = await new Promise((resolve, reject) => {
                    db.run(insertQuery, [
                        jobNumber, customer_name, customer_phone, customer_address,
                        custIdForJob,
                        package_id, safeInstallationDate, safeInstallationTime, assigned_technician_id || null,
                        initialStatus, priority || 'normal', notes || null, equipment_needed || null,
                        estimated_duration || 120, customer_latitude || null, customer_longitude || null,
                        req.session.adminUser || 'admin',
                        assignedAtOnCreate,
                        insertTenantId
                    ], function(err) {
                        if (err) reject(err);
                        else resolve(this.lastID);
                    });
                });
                break;
            } catch (insErr) {
                const msg = String(insErr && insErr.message || '');
                if (/UNIQUE/i.test(msg) && attempt < 7) {
                    logger.warn(`[admin-install-jobs] job_number conflict ${jobNumber}, retry ${attempt + 1}`);
                    continue;
                }
                throw insErr;
            }
        }
        if (!jobId) {
            throw new Error('Gagal mengalokasikan nomor job instalasi');
        }

        // Log status history
        await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO installation_job_status_history (
                    job_id, old_status, new_status, changed_by_type, changed_by_id, notes, tenant_id
                ) VALUES (?, NULL, ?, 'admin', ?, ?, ?)
            `, [jobId, (assigned_technician_id ? 'assigned' : 'scheduled'), req.session.adminUser || 'admin', `Job instalasi dibuat: ${jobNumber}`, tenantIdForInsert()], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        // Jika teknisi dipilih saat create, kirim notifikasi WhatsApp ke teknisi
        if (assigned_technician_id) {
            try {
                // Ambil detail job yang baru dibuat (termasuk nama paket)
                const job = await new Promise((resolve, reject) => {
                    db.get(`
                        SELECT ij.*, p.name as package_name, p.price as package_price
                        FROM installation_jobs ij
                        LEFT JOIN packages p ON ij.package_id = p.id AND p.tenant_id = ij.tenant_id
                        WHERE ij.id = ?${tAnd('ij')}
                    `, [jobId], (err, row) => {
                        if (err) reject(err); else resolve(row);
                    });
                });

                // Ambil detail teknisi
                const technician = await new Promise((resolve, reject) => {
                    db.get('SELECT id, name, phone, role FROM technicians WHERE id = ? AND is_active = 1' + tAnd(''), [assigned_technician_id], (err, row) => {
                        if (err) reject(err); else resolve(row);
                    });
                });

                if (technician) {
                    const whatsappNotifications = require('../config/whatsapp-notifications');

                    const customer = {
                        name: customer_name,
                        phone: customer_phone,
                        address: customer_address,
                        pppoe_username: customer_pppoe_username || null,
                        pppoe_password: customer_pppoe_password || null
                    };
                    const pkg = { name: job.package_name, price: job.package_price };

                    await whatsappNotifications.sendInstallationJobNotification(
                        technician,
                        job,
                        customer,
                        pkg
                    );
                }
            } catch (e) {
                logger.error('Error sending technician notification on create:', e);
            }
            try {
                const fieldNotif = require('../config/technicianFieldNotifications');
                await fieldNotif.notifyInstallationJob(assigned_technician_id, {
                    id: jobId,
                    job_number: jobNumber,
                    customer_name
                });
            } catch (nfErr) {
                logger.warn('Field notification install create:', nfErr.message || nfErr);
            }
        }

        res.json({
            success: true,
            message: 'Jadwal instalasi berhasil dibuat',
            jobNumber,
            jobId
        });

    } catch (error) {
        logger.error('Error creating installation job:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal membuat jadwal instalasi: ' + error.message
        });
    }
});

/**
 * Edit Installation Job - Form page
 */
router.get('/edit/:id', adminAuth, async (req, res) => {
    try {
        const jobId = req.params.id;

        // Get job data
        const job = await new Promise((resolve, reject) => {
            db.get(
                `
                SELECT ij.*, p.name as package_name, t.name as technician_name,
                       c.pppoe_username AS customer_pppoe_username_loaded,
                       c.customer_id AS customer_public_id_loaded,
                       c.username AS customer_login_username_loaded
                FROM installation_jobs ij
                LEFT JOIN packages p ON ij.package_id = p.id AND p.tenant_id = ij.tenant_id
                LEFT JOIN technicians t ON ij.assigned_technician_id = t.id
                LEFT JOIN customers c ON c.id = ij.customer_id
                WHERE ij.id = ?${tAnd('ij')}
            `,
                [jobId],
                (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                }
            );
        });

        if (!job) {
            return res.status(404).send('Jadwal instalasi tidak ditemukan');
        }

        // Get packages dan technicians
        const packages = await billingManager.getPackages();
        const technicians = await new Promise((resolve, reject) => {
            db.all(`SELECT id, name, phone FROM technicians WHERE is_active = 1${tAnd('')} ORDER BY name`, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });

        res.render('admin/installation-job-form', {
            title: `Edit Jadwal Instalasi - ${job.job_number}`,
            packages,
            technicians,
            job, // pass job data for edit mode
            settings: {
                logo_filename: req.appSettings?.logoFilename || 'logo.png',
                company_header: req.appSettings?.companyHeader || ''
            },
            versionInfo: {
                version: '1.0.0',
                buildNumber: '001',
                versionDate: '2024-01-01',
                companyHeader: req.appSettings?.companyHeader || ''
            },
            versionBadge: {
                class: 'badge-primary',
                text: 'v1.0.0'
            }
        });

    } catch (error) {
        logger.error('Error loading edit installation job form:', error);
        res.status(500).send('Internal Server Error');
    }
});

/**
 * Update Installation Job - PUT handler
 */
router.put('/update/:id', adminAuth, async (req, res) => {
    try {
        const jobId = req.params.id;
        const {
            customer_id,
            customer_name, customer_phone, customer_address,
            package_id, installation_date, installation_time,
            assigned_technician_id, priority, notes, equipment_needed,
            estimated_duration, customer_latitude, customer_longitude, status
        } = req.body;

        const custIdUpdate = customer_id ? parseInt(customer_id, 10) : null;
        if (!Number.isFinite(custIdUpdate) || custIdUpdate <= 0) {
            return res.status(400).json({
                success: false,
                message:
                    'ID pelanggan wajib — pilih pelanggan dari pencarian pada form agar job terhubung ke data PPPoE.'
            });
        }

        // Get current job data
        const currentJob = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM installation_jobs WHERE id = ?' + tAnd(''), [jobId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!currentJob) {
            return res.status(404).json({
                success: false,
                message: 'Jadwal instalasi tidak ditemukan'
            });
        }

        const linkedCustomer = await new Promise((resolve, reject) => {
            db.get(
                'SELECT id, name, phone, address FROM customers WHERE id = ?' + tAnd(''),
                [custIdUpdate],
                (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                }
            );
        });
        if (!linkedCustomer) {
            return res.status(400).json({
                success: false,
                message: 'ID pelanggan tidak ditemukan di database.'
            });
        }

        const syncName = linkedCustomer.name || customer_name;
        const syncPhone = linkedCustomer.phone || customer_phone;
        const syncAddr = linkedCustomer.address || customer_address;
        const todayLocalDate = String(getLocalTimestamp() || '').split(' ')[0] || new Date().toISOString().split('T')[0];
        const safeInstallationDate =
            (installation_date !== undefined && installation_date !== null && String(installation_date).trim() !== '')
                ? String(installation_date).trim()
                : (currentJob.installation_date || todayLocalDate);
        const safeInstallationTime =
            (installation_time !== undefined && installation_time !== null && String(installation_time).trim() !== '')
                ? String(installation_time).trim()
                : (currentJob.installation_time || null);

        const newAssignId = assigned_technician_id ? parseInt(assigned_technician_id, 10) : null;
        const oldAssignId = currentJob.assigned_technician_id
            ? parseInt(currentJob.assigned_technician_id, 10)
            : null;
        const assignChanged =
            (Number.isFinite(newAssignId) ? newAssignId : null) !==
            (Number.isFinite(oldAssignId) ? oldAssignId : null);

        // Update installation job
        await new Promise((resolve, reject) => {
            const now = getLocalTimestamp();
            const updateQuery = assignChanged
                ? `
                UPDATE installation_jobs SET
                    customer_id = ?,
                    customer_name = ?, customer_phone = ?, customer_address = ?,
                    package_id = ?, installation_date = ?, installation_time = ?,
                    assigned_technician_id = ?, assigned_at = ?, priority = ?, notes = ?,
                    equipment_needed = ?, estimated_duration = ?,
                    customer_latitude = ?, customer_longitude = ?, status = ?,
                    updated_at = ?
                WHERE id = ?${tAnd('')}
            `
                : `
                UPDATE installation_jobs SET
                    customer_id = ?,
                    customer_name = ?, customer_phone = ?, customer_address = ?,
                    package_id = ?, installation_date = ?, installation_time = ?,
                    assigned_technician_id = ?, priority = ?, notes = ?,
                    equipment_needed = ?, estimated_duration = ?,
                    customer_latitude = ?, customer_longitude = ?, status = ?,
                    updated_at = ?
                WHERE id = ?${tAnd('')}
            `;
            const updateParams = [
                custIdUpdate,
                syncName,
                syncPhone,
                syncAddr,
                package_id,
                safeInstallationDate,
                safeInstallationTime,
                assigned_technician_id || null,
                ...(assignChanged ? [now] : []),
                priority || 'normal',
                notes || null,
                equipment_needed || null,
                estimated_duration || 120,
                customer_latitude || null,
                customer_longitude || null,
                status || currentJob.status,
                now,
                jobId
            ];

            db.run(
                updateQuery,
                updateParams,
                (err) => {
                    if (err) reject(err);
                    else resolve();
                }
            );
        });

        // Log status change if status changed
        if (status && status !== currentJob.status) {
            await new Promise((resolve, reject) => {
                db.run(`
                    INSERT INTO installation_job_status_history (
                        job_id, old_status, new_status, changed_by_type, changed_by_id, notes, tenant_id
                    ) VALUES (?, ?, ?, 'admin', ?, ?, ?)
                `, [
                    jobId, currentJob.status, status, 
                    req.session.adminUser || 'admin',
                    `Status diubah dari ${currentJob.status} ke ${status}`,
                    tenantIdForInsert()
                ], (err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
        }

        const newTechId = newAssignId;
        const oldTechId = oldAssignId;
        if (newTechId && Number.isFinite(newTechId) && newTechId !== oldTechId) {
            try {
                const fieldNotif = require('../config/technicianFieldNotifications');
                await fieldNotif.notifyInstallationJob(newTechId, {
                    id: parseInt(jobId, 10),
                    job_number: currentJob.job_number,
                    customer_name: customer_name || currentJob.customer_name
                });
            } catch (nfErr) {
                logger.warn('Field notification install update assign:', nfErr.message || nfErr);
            }
        }

        res.json({
            success: true,
            message: 'Jadwal instalasi berhasil diperbarui'
        });

    } catch (error) {
        logger.error('Error updating installation job:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal memperbarui jadwal instalasi: ' + error.message
        });
    }
});

/**
 * Delete Installation Job
 */
router.delete('/delete/:id', adminAuth, async (req, res) => {
    try {
        const jobId = req.params.id;

        // Check if job exists
        const job = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM installation_jobs WHERE id = ?' + tAnd(''), [jobId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!job) {
            return res.status(404).json({
                success: false,
                message: 'Jadwal instalasi tidak ditemukan'
            });
        }

        // Don't allow deletion of completed jobs
        if (job.status === 'completed') {
            return res.status(400).json({
                success: false,
                message: 'Tidak dapat menghapus jadwal instalasi yang sudah selesai'
            });
        }

        // Delete job (cascading deletes will handle history and equipment)
        await new Promise((resolve, reject) => {
            db.run('DELETE FROM installation_jobs WHERE id = ?' + tAnd(''), [jobId], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        res.json({
            success: true,
            message: 'Jadwal instalasi berhasil dihapus'
        });

    } catch (error) {
        logger.error('Error deleting installation job:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menghapus jadwal instalasi: ' + error.message
        });
    }
});

/**
 * Cancel Installation Job
 */
router.put('/cancel/:id', adminAuth, async (req, res) => {
    try {
        const jobId = req.params.id;
        const reason = req.body?.reason || 'Dibatalkan oleh admin';

        // Get current job data
        const job = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM installation_jobs WHERE id = ?' + tAnd(''), [jobId], (err, row) => {
                if (err) reject(err); else resolve(row);
            });
        });

        if (!job) {
            return res.status(404).json({ success: false, message: 'Jadwal instalasi tidak ditemukan' });
        }

        if (job.status === 'cancelled') {
            return res.json({ success: true, message: 'Job sudah dibatalkan sebelumnya' });
        }

        // Update status to cancelled
        await new Promise((resolve, reject) => {
            const now = getLocalTimestamp();
            db.run(`
                UPDATE installation_jobs
                SET status = 'cancelled', updated_at = ?
                WHERE id = ?${tAnd('')}
            `, [now, jobId], (err) => { if (err) reject(err); else resolve(); });
        });

        // Log history
        await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO installation_job_status_history (
                    job_id, old_status, new_status, changed_by_type, changed_by_id, notes, tenant_id
                ) VALUES (?, ?, 'cancelled', 'admin', ?, ?, ?)
            `, [jobId, job.status, req.session.adminUser || 'admin', reason, tenantIdForInsert()], (err) => {
                if (err) reject(err); else resolve();
            });
        });

        return res.json({ success: true, message: 'Job berhasil dibatalkan' });
    } catch (error) {
        logger.error('Error cancelling installation job:', error);
        return res.status(500).json({ success: false, message: 'Gagal membatalkan job: ' + error.message });
    }
});

/**
 * Start Installation Job
 */
router.put('/start/:id', adminAuth, async (req, res) => {
    try {
        const jobId = req.params.id;

        const job = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM installation_jobs WHERE id = ?' + tAnd(''), [jobId], (err, row) => {
                if (err) reject(err); else resolve(row);
            });
        });

        if (!job) return res.status(404).json({ success: false, message: 'Job tidak ditemukan' });
        if (job.status === 'cancelled' || job.status === 'completed') {
            return res.status(400).json({ success: false, message: 'Job tidak dapat dimulai' });
        }

        const wallStart = getLocalTimestamp();
        await new Promise((resolve, reject) => {
            db.run(
                `UPDATE installation_jobs SET status = 'in_progress',
                 work_started_at = COALESCE(work_started_at, ?),
                 updated_at = ? WHERE id = ?${tAnd('')}`,
                [wallStart, wallStart, jobId],
                (err) => {
                    if (err) reject(err);
                    else resolve();
                }
            );
        });

        await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO installation_job_status_history (job_id, old_status, new_status, changed_by_type, changed_by_id, notes, tenant_id)
                VALUES (?, ?, 'in_progress', 'admin', ?, ?, ?)
            `, [jobId, job.status, req.session.adminUser || 'admin', 'Job dimulai', tenantIdForInsert()], (err) => {
                if (err) reject(err); else resolve();
            });
        });

        return res.json({ success: true, message: 'Job berhasil dimulai' });
    } catch (error) {
        logger.error('Error starting installation job:', error);
        return res.status(500).json({ success: false, message: 'Gagal memulai job: ' + error.message });
    }
});

/**
 * Complete Installation Job
 */
router.put('/complete/:id', adminAuth, async (req, res) => {
    try {
        const jobId = req.params.id;
        const note = req.body?.note || 'Job ditandai selesai oleh admin';

        const job = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM installation_jobs WHERE id = ?' + tAnd(''), [jobId], (err, row) => {
                if (err) reject(err); else resolve(row);
            });
        });

        if (!job) return res.status(404).json({ success: false, message: 'Job tidak ditemukan' });
        if (job.status === 'cancelled') return res.status(400).json({ success: false, message: 'Job sudah dibatalkan' });
        if (job.status === 'completed') return res.json({ success: true, message: 'Job sudah selesai sebelumnya' });
        if (job.status !== 'in_progress' && job.status !== 'assigned') {
            return res.status(400).json({ success: false, message: 'Hanya job yang sedang proses/ditugaskan yang dapat diselesaikan' });
        }

        await new Promise((resolve, reject) => {
            db.run(`UPDATE installation_jobs SET status = 'completed', updated_at = ? WHERE id = ?${tAnd('')}`, [getLocalTimestamp(), jobId], (err) => {
                if (err) reject(err); else resolve();
            });
        });

        await new Promise((resolve, reject) => {
            db.run(`
                INSERT INTO installation_job_status_history (job_id, old_status, new_status, changed_by_type, changed_by_id, notes, tenant_id)
                VALUES (?, ?, 'completed', 'admin', ?, ?, ?)
            `, [jobId, job.status, req.session.adminUser || 'admin', note, tenantIdForInsert()], (err) => {
                if (err) reject(err); else resolve();
            });
        });

        setImmediate(() => {
            (async () => {
                try {
                    const whatsappNotifications = require('../config/whatsapp-notifications');
                    const waResult = await whatsappNotifications.sendWelcomeMessageOnInstallComplete(job);
                    if (waResult && waResult.success && !waResult.skipped) {
                        logger.info(`Welcome message sent after admin completed job ${jobId}`);
                    } else if (waResult && waResult.skipped) {
                        logger.info(`Welcome message skipped for job ${jobId}: ${waResult.reason}`);
                    } else {
                        logger.warn(`Welcome message failed for job ${jobId}:`, waResult?.error);
                    }
                } catch (waErr) {
                    logger.warn(`Welcome message error for job ${jobId}:`, waErr.message || waErr);
                }
            })();
        });

        return res.json({ success: true, message: 'Job berhasil ditandai selesai' });
    } catch (error) {
        logger.error('Error completing installation job:', error);
        return res.status(500).json({ success: false, message: 'Gagal menandai selesai: ' + error.message });
    }
});

/**
 * Assign Technician to Job
 */
router.post('/assign/:id', adminAuth, async (req, res) => {
    try {
        const jobId = req.params.id;
        const { technician_id } = req.body;

        if (!technician_id) {
            return res.status(400).json({
                success: false,
                message: 'ID teknisi harus diisi'
            });
        }

        // Get current job data
        const currentJob = await new Promise((resolve, reject) => {
            db.get('SELECT * FROM installation_jobs WHERE id = ?' + tAnd(''), [jobId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!currentJob) {
            return res.status(404).json({
                success: false,
                message: 'Jadwal instalasi tidak ditemukan'
            });
        }

        // Update assignment and status
        await new Promise((resolve, reject) => {
            const now = getLocalTimestamp();
            db.run(`
                UPDATE installation_jobs SET
                    assigned_technician_id = ?,
                    assigned_at = ?,
                    status = CASE 
                        WHEN status = 'scheduled' THEN 'assigned'
                        ELSE status
                    END,
                    updated_at = ?
                WHERE id = ?${tAnd('')}
            `, [technician_id, now, now, jobId], (err) => {
                if (err) reject(err);
                else resolve();
            });
        });

        // Log assignment
        const newStatus = currentJob.status === 'scheduled' ? 'assigned' : currentJob.status;
        if (newStatus !== currentJob.status) {
            await new Promise((resolve, reject) => {
                db.run(`
                    INSERT INTO installation_job_status_history (
                        job_id, old_status, new_status, changed_by_type, changed_by_id, notes, tenant_id
                    ) VALUES (?, ?, ?, 'admin', ?, ?, ?)
                `, [
                    jobId, currentJob.status, newStatus,
                    req.session.adminUser || 'admin',
                    `Teknisi ditugaskan: ID ${technician_id}`,
                    tenantIdForInsert()
                ], (err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });
        }

        try {
            const fieldNotif = require('../config/technicianFieldNotifications');
            await fieldNotif.notifyInstallationJob(parseInt(technician_id, 10), {
                id: parseInt(jobId, 10),
                job_number: currentJob.job_number,
                customer_name: currentJob.customer_name
            });
        } catch (nfErr) {
            logger.warn('Field notification install assign:', nfErr.message || nfErr);
        }

        res.json({
            success: true,
            message: 'Teknisi berhasil ditugaskan'
        });

    } catch (error) {
        logger.error('Error assigning technician to job:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menugaskan teknisi: ' + error.message
        });
    }
});

/**
 * View Job Details Page
 */
router.get('/view/:id', adminAuth, async (req, res) => {
    try {
        const jobId = req.params.id;

        const job = await new Promise((resolve, reject) => {
            db.get(
                `
                SELECT ij.*, 
                       p.name as package_name, p.price as package_price,
                       t.name as technician_name, t.phone as technician_phone,
                       (SELECT MIN(h.created_at) FROM installation_job_status_history h
                        WHERE h.job_id = ij.id AND LOWER(TRIM(h.new_status)) = 'assigned') AS assigned_at_history
                FROM installation_jobs ij
                LEFT JOIN packages p ON ij.package_id = p.id AND p.tenant_id = ij.tenant_id
                LEFT JOIN technicians t ON ij.assigned_technician_id = t.id
                WHERE ij.id = ?${tAnd('ij')}
            `,
                [jobId],
                (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                }
            );
        });

        if (!job) {
            return res.status(404).render('admin/error', {
                title: 'Job Tidak Ditemukan',
                message: 'Jadwal instalasi yang dicari tidak ditemukan',
                settings: {
                    logo_filename: req.appSettings?.logoFilename || 'logo.png',
                    company_header: req.appSettings?.companyHeader || ''
                },
                versionInfo: {
                    version: '1.0.0',
                    buildNumber: '001',
                    versionDate: '2024-01-01',
                    companyHeader: req.appSettings?.companyHeader || ''
                },
                versionBadge: {
                    class: 'badge-primary',
                    text: 'v1.0.0'
                }
            });
        }

        // Get status history
        const statusHistory = await new Promise((resolve, reject) => {
            db.all(`
                SELECT * FROM installation_job_status_history 
                WHERE job_id = ? 
                ORDER BY created_at DESC
            `, [jobId], (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        // Get available technicians for reassignment
        const technicians = await new Promise((resolve, reject) => {
            db.all('SELECT id, name, phone, role FROM technicians WHERE is_active = 1' + tAnd('') + ' ORDER BY name', (err, rows) => {
                if (err) reject(err);
                else resolve(rows || []);
            });
        });

        const displayAssignedAt = job.assigned_at || job.assigned_at_history || null;
        const technicianInstallCompletion = extractTechnicianInstallCompletion(job);
        const adminJobNotes = stripTechnicianInstallCompletionNotes(job.notes);
        const appPublicBase = (process.env.PUBLIC_APP_BASE_URL || '').replace(/\/$/, '');

        res.render('admin/installation-job-detail', {
            title: 'Detail Job Instalasi',
            job,
            displayAssignedAt,
            technicianInstallCompletion,
            adminJobNotes,
            appPublicBase,
            statusHistory,
            technicians,
            settings: {
                logo_filename: req.appSettings?.logoFilename || 'logo.png',
                company_header: req.appSettings?.companyHeader || ''
            },
            versionInfo: {
                version: '1.0.0',
                buildNumber: '001',
                versionDate: '2024-01-01',
                companyHeader: req.appSettings?.companyHeader || ''
            },
            versionBadge: {
                class: 'badge-primary',
                text: 'v1.0.0'
            }
        });

    } catch (error) {
        logger.error('Error viewing job details:', error);
        res.status(500).render('admin/error', {
            title: 'Error',
            message: 'Terjadi kesalahan saat memuat detail job instalasi',
            settings: {
                logo_filename: req.appSettings?.logoFilename || 'logo.png',
                company_header: req.appSettings?.companyHeader || ''
            },
            versionInfo: {
                version: '1.0.0',
                buildNumber: '001',
                versionDate: '2024-01-01',
                companyHeader: req.appSettings?.companyHeader || ''
            },
            versionBadge: {
                class: 'badge-primary',
                text: 'v1.0.0'
            }
        });
    }
});

/**
 * Search customers for installation job creation (harus sebelum GET /api/:id agar tidak tertangkap sebagai id job)
 */
router.get('/api/search-customers', adminAuth, async (req, res) => {
    try {
        const { q: searchTerm } = req.query;

        if (!searchTerm || String(searchTerm).trim().length < 1) {
            return res.json({
                success: true,
                customers: [],
                message: 'Masukkan kata kunci pencarian'
            });
        }

        const customers = await billingManager.searchCustomers(searchTerm, { limit: 100 });

        res.json({
            success: true,
            customers: customers || [],
            count: customers ? customers.length : 0
        });
    } catch (error) {
        logger.error('Error searching customers:', error);
        res.status(500).json({
            success: false,
            message: 'Error searching customers',
            error: error.message
        });
    }
});

/**
 * Get customer details by ID (billing) — harus sebelum GET /api/:id
 */
router.get('/api/customer/:id', adminAuth, async (req, res) => {
    try {
        const { id } = req.params;

        const customer = await billingManager.getCustomerById(id);

        if (!customer) {
            return res.status(404).json({
                success: false,
                message: 'Customer tidak ditemukan'
            });
        }

        res.json({
            success: true,
            customer
        });
    } catch (error) {
        logger.error('Error getting customer details:', error);
        res.status(500).json({
            success: false,
            message: 'Error getting customer details',
            error: error.message
        });
    }
});

/**
 * Password Cleartext-Password dari radcheck untuk username PPPoE (harus sebelum GET /api/:id)
 */
router.get('/api/pppoe-password', adminAuth, async (req, res) => {
    try {
        const username = req.query.username != null ? String(req.query.username).trim() : '';
        if (!username) {
            return res.json({ success: true, password: null, username: '' });
        }
        const { resolvePppoeCleartextFromRadiusOnly } = require('../utils/pppoePasswordPolicy');
        const password = await resolvePppoeCleartextFromRadiusOnly(username);
        res.json({ success: true, password, username });
    } catch (error) {
        logger.error('[admin-install] pppoe-password:', error);
        res.status(500).json({
            success: false,
            message: error.message || 'Gagal membaca password RADIUS'
        });
    }
});

/**
 * Get Job Details for API
 */
router.get('/api/:id', adminAuth, async (req, res) => {
    try {
        const jobId = req.params.id;

        const job = await new Promise((resolve, reject) => {
            db.get(`
                SELECT ij.*, 
                       p.name as package_name, p.price as package_price,
                       t.name as technician_name, t.phone as technician_phone
                FROM installation_jobs ij
                LEFT JOIN packages p ON ij.package_id = p.id AND p.tenant_id = ij.tenant_id
                LEFT JOIN technicians t ON ij.assigned_technician_id = t.id
                WHERE ij.id = ?${tAnd('ij')}
            `, [jobId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!job) {
            return res.status(404).json({
                success: false,
                message: 'Jadwal instalasi tidak ditemukan'
            });
        }

        res.json({
            success: true,
            job
        });

    } catch (error) {
        logger.error('Error getting job details:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal mengambil detail jadwal instalasi'
        });
    }
});

/**
 * Assign Technician to Installation Job
 */
router.post('/assign-technician', adminAuth, async (req, res) => {
    try {
        const { jobId, technicianId, notes, priority } = req.body;

        if (!jobId || !technicianId) {
            return res.status(400).json({
                success: false,
                message: 'Job ID dan Technician ID diperlukan'
            });
        }

        // Get job details
        const job = await new Promise((resolve, reject) => {
            db.get(`
                SELECT ij.*, 
                       p.name as package_name, p.price as package_price,
                       c.name as customer_name, c.phone as customer_phone, c.address as customer_address
                FROM installation_jobs ij
                LEFT JOIN packages p ON ij.package_id = p.id AND p.tenant_id = ij.tenant_id
                LEFT JOIN customers c ON ij.customer_id = c.id
                WHERE ij.id = ?${tAnd('ij')}
            `, [jobId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!job) {
            return res.status(404).json({
                success: false,
                message: 'Job instalasi tidak ditemukan'
            });
        }

        // Get technician details
        const technician = await new Promise((resolve, reject) => {
            db.get('SELECT id, name, phone, role FROM technicians WHERE id = ? AND is_active = 1' + tAnd(''), [technicianId], (err, row) => {
                if (err) reject(err);
                else resolve(row);
            });
        });

        if (!technician) {
            return res.status(404).json({
                success: false,
                message: 'Teknisi tidak ditemukan atau tidak aktif'
            });
        }

        // Update job assignment
        await new Promise((resolve, reject) => {
            const now = getLocalTimestamp();
            const updateQuery = `
                UPDATE installation_jobs 
                SET assigned_technician_id = ?, 
                    assigned_at = ?,
                    status = 'assigned',
                    priority = ?,
                    notes = COALESCE(?, notes),
                    updated_at = ?
                WHERE id = ?${tAnd('')}
            `;
            
            db.run(updateQuery, [technicianId, now, priority || 'normal', notes || null, now, jobId], function(err) {
                if (err) reject(err);
                else resolve(this);
            });
        });

        // Send WhatsApp notification to technician
        try {
            const whatsappNotifications = require('../config/whatsapp-notifications');
            
            // Prepare customer data
            const customer = {
                name: job.customer_name,
                phone: job.customer_phone,
                address: job.customer_address
            };

            // Prepare package data
            const package = {
                name: job.package_name,
                price: job.package_price
            };

            // Send notification
            const notificationResult = await whatsappNotifications.sendInstallationJobNotification(
                technician, 
                job, 
                customer, 
                package
            );

            if (notificationResult.success) {
                logger.info(`WhatsApp notification sent to technician ${technician.name} for job ${job.job_number}`);
            } else {
                logger.warn(`Failed to send WhatsApp notification to technician ${technician.name}:`, notificationResult.error);
            }

        } catch (notificationError) {
            logger.error('Error sending WhatsApp notification:', notificationError);
            // Don't fail the assignment if notification fails
        }

        try {
            const fieldNotif = require('../config/technicianFieldNotifications');
            await fieldNotif.notifyInstallationJob(parseInt(technicianId, 10), {
                id: parseInt(jobId, 10),
                job_number: job.job_number,
                customer_name: job.customer_name
            });
        } catch (nfErr) {
            logger.warn('Field notification install assign (API):', nfErr.message || nfErr);
        }

        res.json({
            success: true,
            message: `Teknisi ${technician.name} berhasil ditugaskan untuk job ${job.job_number}`,
            data: {
                jobId,
                technicianId,
                technicianName: technician.name,
                status: 'assigned',
                priority: priority || 'normal',
                notes: notes || null
            }
        });

    } catch (error) {
        logger.error('Error assigning technician:', error);
        res.status(500).json({
            success: false,
            message: 'Gagal menugaskan teknisi: ' + error.message
        });
    }
});

module.exports = router;