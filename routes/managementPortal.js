'use strict';

const express = require('express');
const multer = require('multer');
const tenantStore = require('../config/platform/tenantStore');
const tenantBackup = require('../config/platform/tenantBackup');
const dashboardMetrics = require('../config/platform/dashboardMetrics');
const platformFinanceService = require('../config/platform/platformFinanceService');
const financeViewHelpers = require('../config/platform/financeViewHelpers');
const { platformAuth, platformGuest } = require('../middleware/platformAuth');
const {
    getTenantBaseDomain,
    getTenantHostname,
    getTenantLoginUrl,
    getDevTenantLoginUrl,
} = require('../config/platform/tenantUrls');
const managementMobileRouter = require('./managementMobile');
const managementSettingsRouter = require('./managementSettings');
const managementFinanceRouter = require('./managementFinance');
const managementPopRouter = require('./managementPop');
const managementVpnRouter = require('./managementVpn');
const managementNmsRouter = require('./managementNms');
const nginxManager = require('../config/platform/nginxManager');
const { formatRupiah, formatRupiahShort } = require('../config/platform/formatRupiah');
const masterTenantService = require('../config/platform/masterTenantService');

const router = express.Router();

const tenantRestoreUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter(req, file, cb) {
        const name = String(file.originalname || '').toLowerCase();
        if (name.endsWith('.json')) cb(null, true);
        else cb(new Error('Hanya file JSON backup yang diizinkan'));
    },
});

const tenantExcelUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter(req, file, cb) {
        const name = String(file.originalname || '').toLowerCase();
        if (name.endsWith('.xlsx')) cb(null, true);
        else cb(new Error('Hanya file Excel (.xlsx) yang diizinkan'));
    },
});

function tenantsListUrl(query = '') {
    return `/management/tenants${query ? (query.startsWith('?') ? query : `?${query}`) : ''}`;
}

function tenantUrlContext(subdomain) {
    return {
        tenantHostname: getTenantHostname(subdomain),
        tenantLoginUrl: getTenantLoginUrl(subdomain),
        tenantDevLoginUrl: getDevTenantLoginUrl(subdomain),
        tenantBaseDomain: getTenantBaseDomain(),
    };
}

router.get('/', (req, res) => {
    if (req.session?.isPlatformAdmin) return res.redirect('/management/dashboard');
    return res.redirect('/management/login');
});

router.get('/login', platformGuest, (req, res) => {
    res.render('platform/login', {
        layout: false,
        title: 'Kalimasada Management Portal',
        error: req.query.error || null,
        success: req.query.success || null,
    });
});

router.post('/login', platformGuest, async (req, res) => {
    try {
        const { email, password } = req.body;
        const admin = await tenantStore.verifySuperAdmin(email, password);
        if (!admin) {
            return res.render('platform/login', {
                layout: false,
                title: 'Kalimasada Management Portal',
                error: 'Email atau password tidak valid.',
                success: null,
            });
        }
        req.session.isPlatformAdmin = true;
        req.session.platformAdminId = admin.id;
        req.session.platformAdminEmail = admin.email;
        req.session.platformAdminName = admin.name;
        await tenantStore.auditLog({
            actorType: 'SuperAdmin',
            actorId: admin.id,
            action: 'platform_login',
            ip: req.ip,
        });
        return req.session.save(() => res.redirect('/management/dashboard'));
    } catch (err) {
        console.error('[platform] login error:', err);
        return res.status(500).render('platform/login', {
            layout: false,
            title: 'Kalimasada Management Portal',
            error: 'Terjadi kesalahan sistem.',
            success: null,
        });
    }
});

router.get('/logout', (req, res) => {
    req.session.destroy(() => {
        res.clearCookie('admin_session');
        res.redirect('/management/login');
    });
});

router.use(platformAuth);

router.use((req, res, next) => {
    res.locals.formatRupiah = formatRupiah;
    res.locals.formatRupiahShort = formatRupiahShort;
    const featureFlags = require('../config/platform/managementFeatureFlags');
    res.locals.showFinanceTaxFeesMenu = !!featureFlags.showFinanceTaxFeesMenu;
    next();
});

router.use(async (req, res, next) => {
    try {
        const platformSettingsService = require('../config/platform/platformSettingsService');
        res.locals.platformCompany = await platformSettingsService.getCompanyProfile();
    } catch (_) {
        const platformSettingsService = require('../config/platform/platformSettingsService');
        res.locals.platformCompany = platformSettingsService.DEFAULT_COMPANY;
    }
    next();
});

router.get('/reverse-proxy', (req, res) => {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    res.redirect(`/management/settings/reverse-proxy${qs}`);
});
router.get('/reverse-proxy/*', (req, res) => {
    const rest = req.params[0] || '';
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    res.redirect(`/management/settings/reverse-proxy/${rest}${qs}`);
});
router.use('/mobile-app', managementMobileRouter);
router.use('/settings', managementSettingsRouter);
router.get('/master-packages', (req, res) => {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    res.redirect(`/management/settings/packages${qs}`);
});
router.get('/master-packages/*', (req, res) => {
    const rest = req.params[0] || '';
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    res.redirect(`/management/settings/packages/${rest}${qs}`);
});
router.use('/finance', managementFinanceRouter);
router.use('/pop', managementPopRouter);
router.use('/vpn', managementVpnRouter);
router.use('/nms', managementNmsRouter);

const DASHBOARD_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

async function getCustomerInsights() {
    const joinedAt = "DATE(COALESCE(NULLIF(c.join_date, ''), NULLIF(c.created_at, '')))";
    const operationalCustomers = `customers c JOIN tenants t ON t.id = c.tenant_id WHERE ${tenantStore.OPERATIONAL_TENANT_WHERE}`;
    const now = new Date();
    const growth = [];
    for (let i = 5; i >= 0; i -= 1) {
        const year = now.getFullYear();
        const monthIndex = now.getMonth() - i;
        const end = new Date(year, monthIndex + 1, 0);
        const endStr = `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}`;
        const row = await tenantStore.dbGet(
            `SELECT COUNT(*) AS total FROM ${operationalCustomers} AND (${joinedAt} IS NULL OR ${joinedAt} <= DATE(?))`,
            [endStr]
        );
        growth.push({ label: DASHBOARD_MONTHS[end.getMonth()], value: Number(row?.total) || 0 });
    }

    const monthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    const newRow = await tenantStore.dbGet(
        `SELECT COUNT(*) AS total FROM ${operationalCustomers} AND ${joinedAt} >= DATE(?)`,
        [monthStart]
    );

    const topTenants = await tenantStore.dbAll(
        `SELECT t.id, t.name, t.subdomain, COUNT(c.id) AS total
         FROM tenants t
         LEFT JOIN customers c ON c.tenant_id = t.id
         WHERE t.deleted_at IS NULL AND COALESCE(t.is_master, 0) = 0
         GROUP BY t.id
         ORDER BY total DESC, t.name COLLATE NOCASE ASC
         LIMIT 5`
    );

    return {
        growth,
        newThisMonth: Number(newRow?.total) || 0,
        topTenants: topTenants.map((t) => ({ ...t, total: Number(t.total) || 0 })),
    };
}

router.get('/dashboard', async (req, res) => {
    try {
        const stats = await tenantStore.getExtendedGlobalStats();
        const tenants = await tenantStore.listOperationalTenants();
        const recent = await Promise.all(
            tenants.slice(0, 5).map(async (t) => ({
                ...t,
                usage: await tenantStore.getTenantStats(t.id),
            }))
        );
        const radius = await dashboardMetrics.getRadiusHealth();

        const tenantStatus = { active: 0, suspended: 0, other: 0 };
        tenants.forEach((t) => {
            if (t.status === 'active') tenantStatus.active += 1;
            else if (t.status === 'suspended') tenantStatus.suspended += 1;
            else tenantStatus.other += 1;
        });

        const invoiceSummary = { invoiced: 0, pending: 0, paid: 0, sent: 0, draft: 0, total: 0, paidAmount: 0, unpaidAmount: 0 };
        try {
            const rows = await platformFinanceService.listTenantInvoiceOverview(
                platformFinanceService.defaultDateRange({})
            );
            rows.forEach((row) => {
                if (!row.has_invoice) {
                    invoiceSummary.pending += 1;
                    return;
                }
                const amount = Number(row.total_amount) || 0;
                invoiceSummary.invoiced += 1;
                invoiceSummary.total += amount;
                if (row.status === 'paid') {
                    invoiceSummary.paid += 1;
                    invoiceSummary.paidAmount += amount;
                } else {
                    if (row.status === 'sent') invoiceSummary.sent += 1;
                    else invoiceSummary.draft += 1;
                    invoiceSummary.unpaidAmount += amount;
                }
            });
        } catch (err) {
            console.warn('[platform] dashboard invoice summary:', err.message);
        }

        let customerInsights = { growth: [], newThisMonth: 0, topTenants: [] };
        try {
            customerInsights = await getCustomerInsights();
        } catch (err) {
            console.warn('[platform] dashboard customer insights:', err.message);
        }

        let financeOverview = null;
        try {
            financeOverview = await platformFinanceService.getIncomeExpenseOverview({ months: 6 });
        } catch (err) {
            console.warn('[platform] dashboard finance overview:', err.message);
        }

        res.render('platform/dashboard', {
            title: 'Dashboard',
            stats,
            radius,
            recentTenants: recent,
            tenantStatus,
            invoiceSummary,
            customerInsights,
            financeOverview,
            fin: financeViewHelpers,
            formatRupiah,
            formatRupiahShort,
            adminName: req.session.platformAdminName,
        });
    } catch (err) {
        console.error('[platform] dashboard:', err);
        res.status(500).send('Error loading dashboard');
    }
});

router.get('/dashboard/api/metrics', async (req, res) => {
    try {
        const payload = await dashboardMetrics.getDashboardMetrics();
        res.json(payload);
    } catch (err) {
        console.error('[platform] dashboard metrics:', err);
        res.status(500).json({
            success: false,
            message: err.message || 'Gagal memuat metrik dashboard',
        });
    }
});

router.get('/tenants', async (req, res) => {
    try {
        const period = tenantStore.resolveStatsPeriod({
            month: req.query.month,
            year: req.query.year,
        });
        const tenants = await tenantStore.listOperationalTenants();
        const withStats = await Promise.all(
            tenants.map(async (t) => ({
                ...t,
                usage: await tenantStore.getTenantStats(t.id, {
                    month: period.month,
                    year: period.year,
                    periodFilter: true,
                }),
            }))
        );
        const backups = tenantBackup.listTenantBackups();
        const createDraft = req.session.tenantCreateDraft || null;
        delete req.session.tenantCreateDraft;
        res.render('platform/tenants/index', {
            title: 'Kelola Tenant',
            tenants: withStats,
            backups,
            createDraft,
            tenantBaseDomain: getTenantBaseDomain(),
            filters: {
                month: period.month,
                year: period.year,
                label: period.label,
                isFullYear: period.isFullYear,
            },
            adminName: req.session.platformAdminName,
            flash: req.query,
        });
    } catch (err) {
        console.error('[platform] tenants list:', err);
        res.status(500).send('Error loading tenants');
    }
});

router.get('/tenants/backup/download', async (req, res) => {
    try {
        const { payload, filename } = await tenantBackup.exportTenantBackup();
        await tenantStore.auditLog({
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'tenant_registry_backup',
            details: { filename, tenant_count: payload.tenant_count },
            ip: req.ip,
        });
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(JSON.stringify(payload, null, 2));
    } catch (err) {
        console.error('[platform] tenant backup:', err);
        res.redirect(tenantsListUrl(`error=${encodeURIComponent(err.message)}`));
    }
});

router.get('/tenants/backup/excel', async (req, res) => {
    try {
        const buffer = await tenantBackup.buildTenantExcelBuffer({ includeData: true });
        const now = new Date();
        const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        const filename = `tenants_export_${stamp}.xlsx`;
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(Buffer.from(buffer));
    } catch (err) {
        console.error('[platform] tenant excel export:', err);
        res.redirect(tenantsListUrl(`error=${encodeURIComponent(err.message)}`));
    }
});

router.get('/tenants/backup/template', async (req, res) => {
    try {
        const buffer = await tenantBackup.buildTenantExcelBuffer({ templateOnly: true });
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="template_import_tenant.xlsx"');
        res.send(Buffer.from(buffer));
    } catch (err) {
        console.error('[platform] tenant excel template:', err);
        res.redirect(tenantsListUrl(`error=${encodeURIComponent(err.message)}`));
    }
});

router.get('/tenants/backup/file/:filename', async (req, res) => {
    try {
        const full = tenantBackup.getBackupFilePath(req.params.filename);
        res.download(full);
    } catch (err) {
        res.status(404).send(err.message);
    }
});

router.post('/tenants/backup/restore', (req, res) => {
    tenantRestoreUpload.single('backup_file')(req, res, async (uploadErr) => {
        try {
            if (uploadErr) {
                return res.redirect(tenantsListUrl(`error=${encodeURIComponent(uploadErr.message)}`));
            }
            if (!req.file) {
                return res.redirect(tenantsListUrl('error=' + encodeURIComponent('Pilih file backup JSON terlebih dahulu')));
            }

            let payload;
            try {
                payload = tenantBackup.validateBackupPayload(JSON.parse(req.file.buffer.toString('utf8')));
            } catch (parseErr) {
                return res.redirect(tenantsListUrl(`error=${encodeURIComponent(parseErr.message)}`));
            }

            const mode = req.body.mode === 'merge' ? 'merge' : 'create_only';
            const result = await tenantBackup.restoreTenantBackup(payload, { mode });

            await tenantStore.auditLog({
                actorType: 'SuperAdmin',
                actorId: req.session.platformAdminId,
                action: 'tenant_registry_restore',
                details: { mode, source: 'upload', ...result },
                ip: req.ip,
            });

            try {
                await nginxManager.syncTenantsAndApply();
            } catch (e) {
                console.warn('[platform] nginx sync after tenant restore:', e.message);
            }

            const errQ = result.errors.length
                ? `&warn=${encodeURIComponent(`${result.errors.length} baris gagal`)}`
                : '';
            res.redirect(tenantsListUrl(
                `success=restored&created=${result.created}&updated=${result.updated}&skipped=${result.skipped}${errQ}`
            ));
        } catch (err) {
            console.error('[platform] tenant restore upload:', err);
            res.redirect(tenantsListUrl(`error=${encodeURIComponent(err.message)}`));
        }
    });
});

router.post('/tenants/backup/restore/:filename', async (req, res) => {
    try {
        const payload = tenantBackup.readBackupFile(req.params.filename);
        const mode = req.body.mode === 'create_only' ? 'create_only' : 'merge';
        const result = await tenantBackup.restoreTenantBackup(payload, { mode });

        await tenantStore.auditLog({
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'tenant_registry_restore',
            details: { source: req.params.filename, mode, ...result },
            ip: req.ip,
        });

        try {
            await nginxManager.syncTenantsAndApply();
        } catch (e) {
            console.warn('[platform] nginx sync after tenant restore:', e.message);
        }

        res.redirect(tenantsListUrl(
            `success=restored&created=${result.created}&updated=${result.updated}&skipped=${result.skipped}`
        ));
    } catch (err) {
        console.error('[platform] tenant restore file:', err);
        res.redirect(tenantsListUrl(`error=${encodeURIComponent(err.message)}`));
    }
});

router.post('/tenants/backup/import-excel', (req, res) => {
    tenantExcelUpload.single('excel_file')(req, res, async (uploadErr) => {
        try {
            if (uploadErr) {
                return res.redirect(tenantsListUrl(`error=${encodeURIComponent(uploadErr.message)}`));
            }
            if (!req.file) {
                return res.redirect(tenantsListUrl('error=' + encodeURIComponent('Pilih file Excel (.xlsx) terlebih dahulu')));
            }

            const rows = await tenantBackup.parseTenantsFromExcel(req.file.buffer);
            const mode = req.body.mode === 'merge' ? 'merge' : 'create_only';
            const result = await tenantBackup.restoreTenantRegistry(rows, { mode });

            await tenantStore.auditLog({
                actorType: 'SuperAdmin',
                actorId: req.session.platformAdminId,
                action: 'tenant_excel_import',
                details: { mode, filename: req.file.originalname, ...result },
                ip: req.ip,
            });

            try {
                await nginxManager.syncTenantsAndApply();
            } catch (e) {
                console.warn('[platform] nginx sync after tenant excel import:', e.message);
            }

            const errQ = result.errors.length
                ? `&warn=${encodeURIComponent(`${result.errors.length} baris gagal`)}`
                : '';
            res.redirect(tenantsListUrl(
                `success=imported&created=${result.created}&updated=${result.updated}&skipped=${result.skipped}${errQ}`
            ));
        } catch (err) {
            console.error('[platform] tenant excel import:', err);
            res.redirect(tenantsListUrl(`error=${encodeURIComponent(err.message)}`));
        }
    });
});

router.get('/tenants/mrtg', (req, res) => {
    res.render('platform/tenants/mrtg', {
        title: 'MRTG',
        adminName: req.session.platformAdminName,
    });
});

router.get('/tenants/new', async (req, res) => {
    res.render('platform/tenants/form', {
        title: 'Tambah Tenant',
        tenant: null,
        tenantBaseDomain: getTenantBaseDomain(),
        adminName: req.session.platformAdminName,
        error: null,
    });
});

router.post('/tenants', async (req, res) => {
    try {
        const tenant = await tenantStore.createTenant({
            name: req.body.name,
            owner_name: req.body.owner_name,
            owner_email: req.body.owner_email,
            owner_phone: req.body.owner_phone,
            subdomain: req.body.subdomain,
            admin_username: req.body.admin_username,
            admin_password: req.body.admin_password,
        });
        await tenantStore.auditLog({
            tenantId: tenant.id,
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'tenant_created',
            details: { subdomain: tenant.subdomain },
            ip: req.ip,
        });
        let nginxQ = '';
        try {
            const syncResult = await nginxManager.syncTenantsAndApply();
            if (!syncResult.ok) {
                console.warn('[platform] nginx sync after create:', syncResult.message);
                nginxQ = `&nginx_warn=${encodeURIComponent(syncResult.message)}`;
            }
        } catch (e) {
            console.warn('[platform] nginx sync after create:', e.message);
            nginxQ = `&nginx_warn=${encodeURIComponent(e.message)}`;
        }
        return res.redirect(`/management/tenants/${tenant.id}?success=created${nginxQ}`);
    } catch (err) {
        if (req.body.from === 'modal') {
            req.session.tenantCreateDraft = {
                values: {
                    name: req.body.name || '',
                    owner_name: req.body.owner_name || '',
                    owner_email: req.body.owner_email || '',
                    owner_phone: req.body.owner_phone || '',
                    subdomain: req.body.subdomain || '',
                    admin_username: req.body.admin_username || '',
                },
                error: err.message,
            };
            return res.redirect(tenantsListUrl());
        }
        return res.status(400).render('platform/tenants/form', {
            title: 'Tambah Tenant',
            tenant: req.body,
            tenantBaseDomain: getTenantBaseDomain(),
            adminName: req.session.platformAdminName,
            error: err.message,
        });
    }
});

router.get('/tenants/:id', async (req, res) => {
    try {
        const tenant = await tenantStore.getTenantById(req.params.id);
        if (!tenant || tenant.is_master) return res.status(404).send('Tenant tidak ditemukan');
        const { getFullSettingsForTenantId } = require('../config/platform/tenantSettingsManager');
        const tenantSettings = await getFullSettingsForTenantId(tenant.id);
        const period = tenantStore.resolveStatsPeriod({
            month: req.query.month,
            year: req.query.year,
        });
        const usage = await tenantStore.getTenantStats(tenant.id, {
            month: period.month,
            year: period.year,
            periodFilter: true,
        });
        const logs = await tenantStore.getDb().all
            ? await new Promise((resolve) => {
                tenantStore.getDb().all(
                    'SELECT * FROM tenant_provisioning_logs WHERE tenant_id = ? ORDER BY id DESC LIMIT 20',
                    [tenant.id],
                    (_, rows) => resolve(rows || [])
                );
            })
            : [];
        const q = req.query || {};
        res.render('platform/tenants/show', {
            title: tenant.name,
            tenant: { ...tenant, settings: tenantSettings },
            usage,
            logs,
            filters: {
                month: period.month,
                year: period.year,
                label: period.label,
                isFullYear: period.isFullYear,
            },
            ...tenantUrlContext(tenant.subdomain),
            adminName: req.session.platformAdminName,
            // Jangan teruskan month/year ke flash — bentrok dengan filter periode.
            flash: {
                success: q.success,
                error: q.error,
                nginx_warn: q.nginx_warn,
            },
        });
    } catch (err) {
        console.error('[platform] tenant show:', err);
        res.status(500).send('Error loading tenant');
    }
});

router.get('/tenants/:id/edit', async (req, res) => {
    const tenant = await tenantStore.getTenantById(req.params.id);
    if (!tenant || tenant.is_master) return res.status(404).send('Tenant tidak ditemukan');
    const { getFullSettingsForTenantId } = require('../config/platform/tenantSettingsManager');
    const tenantSettings = await getFullSettingsForTenantId(tenant.id);
    res.render('platform/tenants/form', {
        title: `Edit ${tenant.name}`,
        tenant: { ...tenant, settings: tenantSettings },
        tenantBaseDomain: getTenantBaseDomain(),
        adminName: req.session.platformAdminName,
        error: null,
    });
});

router.post('/tenants/:id', async (req, res) => {
    try {
        const existing = await tenantStore.getTenantById(req.params.id);
        if (!existing || existing.is_master) {
            return res.status(404).send('Tenant tidak ditemukan');
        }
        const tenant = await tenantStore.updateTenant(req.params.id, {
            name: req.body.name,
            owner_name: req.body.owner_name,
            owner_email: req.body.owner_email,
            owner_phone: req.body.owner_phone,
            subdomain: req.body.subdomain,
            admin_username: req.body.admin_username,
            admin_password: req.body.admin_password,
        });
        await tenantStore.auditLog({
            tenantId: tenant.id,
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'tenant_updated',
            ip: req.ip,
        });
        let nginxQ = '';
        try {
            const syncResult = await nginxManager.syncTenantsAndApply();
            if (!syncResult.ok) {
                console.warn('[platform] nginx sync after update:', syncResult.message);
                nginxQ = `&nginx_warn=${encodeURIComponent(syncResult.message)}`;
            }
        } catch (e) {
            console.warn('[platform] nginx sync after update:', e.message);
            nginxQ = `&nginx_warn=${encodeURIComponent(e.message)}`;
        }
        return res.redirect(`/management/tenants/${tenant.id}?success=updated${nginxQ}`);
    } catch (err) {
        return res.status(400).render('platform/tenants/form', {
            title: 'Edit Tenant',
            tenant: { ...req.body, id: req.params.id },
            tenantBaseDomain: getTenantBaseDomain(),
            adminName: req.session.platformAdminName,
            error: err.message,
        });
    }
});

router.post('/tenants/:id/credentials', async (req, res) => {
    try {
        const creds = await tenantStore.updateTenantAdminCredentials(req.params.id, {
            admin_username: req.body.admin_username,
            admin_password: req.body.admin_password,
        });
        await tenantStore.auditLog({
            tenantId: Number(req.params.id),
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'tenant_credentials_updated',
            details: { admin_username: creds.admin_username },
            ip: req.ip,
        });
        return res.redirect(`/management/tenants/${req.params.id}?success=credentials`);
    } catch (err) {
        return res.redirect(`/management/tenants/${req.params.id}?error=${encodeURIComponent(err.message)}`);
    }
});

function tenantActionRedirect(req, id, query = '') {
    const base = req.body.redirect === 'list' ? '/management/tenants' : `/management/tenants/${id}`;
    return query ? `${base}?${query}` : base;
}

router.post('/tenants/:id/rename', async (req, res) => {
    try {
        const existing = await tenantStore.getTenantById(req.params.id);
        if (!existing || existing.is_master) {
            return res.redirect('/management/tenants?error=Tenant+tidak+ditemukan');
        }
        const name = String(req.body.name || '').replace(/\s+/g, ' ').trim();
        if (!name) throw new Error('Nama tenant wajib diisi.');
        if (name.length > 120) throw new Error('Nama tenant maksimal 120 karakter.');
        if (name === existing.name) {
            return res.redirect(tenantActionRedirect(req, existing.id));
        }
        await tenantStore.updateTenant(existing.id, { name });
        await tenantStore.auditLog({
            tenantId: existing.id,
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'tenant_renamed',
            details: { from: existing.name, to: name },
            ip: req.ip,
        });
        return res.redirect(tenantActionRedirect(req, existing.id, 'success=renamed'));
    } catch (err) {
        return res.redirect(tenantActionRedirect(req, req.params.id, `error=${encodeURIComponent(err.message)}`));
    }
});

router.post('/tenants/:id/delete', async (req, res) => {
    try {
        const existing = await tenantStore.getTenantById(req.params.id);
        if (!existing || existing.is_master) {
            return res.redirect('/management/tenants?error=Tenant+tidak+ditemukan');
        }
        if (String(req.body.confirm_text || '').trim().toUpperCase() !== 'YES') {
            throw new Error('Ketik YES untuk konfirmasi. Tenant tidak dihapus.');
        }
        await tenantStore.deleteTenant(req.params.id);
        await tenantStore.auditLog({
            tenantId: Number(req.params.id),
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'tenant_deleted',
            ip: req.ip,
        });
        // Jangan tunggu reload Nginx (~detik) — sync di background agar UI langsung kembali.
        tenantStore.scheduleNginxTenantSync('tenant-delete');
        res.redirect('/management/tenants?success=deleted');
    } catch (err) {
        const raw = String(err.message || 'Gagal menghapus tenant');
        const friendly = /FOREIGN KEY constraint failed/i.test(raw)
            ? 'Gagal menghapus tenant karena masih ada data terkait. Coba lagi atau hubungi admin teknis.'
            : raw;
        res.redirect(tenantActionRedirect(req, req.params.id, `error=${encodeURIComponent(friendly)}`));
    }
});

router.get('/master-tenant', async (req, res) => {
    try {
        const master = await tenantStore.getMasterTenant();
        if (!master) {
            return res.redirect('/management/master-tenant/setup');
        }
        const period = tenantStore.resolveStatsPeriod({
            month: req.query.month,
            year: req.query.year,
        });
        const overview = await masterTenantService.getMasterOverview({
            month: period.month,
            year: period.year,
        });
        res.render('platform/master-tenant/index', {
            title: 'Master Tenant',
            master,
            overview,
            filters: {
                month: period.month,
                year: period.year,
                label: period.label,
                isFullYear: period.isFullYear,
            },
            adminName: req.session.platformAdminName,
            flash: req.query,
            ...tenantUrlContext(master.subdomain),
        });
    } catch (err) {
        console.error('[platform] master tenant:', err);
        res.status(500).send('Error loading master tenant');
    }
});

router.get('/master-tenant/setup', async (req, res) => {
    try {
        const master = await tenantStore.getMasterTenant();
        if (master) {
            return res.redirect('/management/master-tenant');
        }
        res.render('platform/master-tenant/setup', {
            title: 'Setup Master Tenant',
            adminName: req.session.platformAdminName,
            error: req.query.error || null,
        });
    } catch (err) {
        console.error('[platform] master tenant setup:', err);
        res.status(500).send('Error loading setup');
    }
});

router.post('/master-tenant/credentials', async (req, res) => {
    try {
        const master = await tenantStore.getMasterTenant();
        if (!master) {
            return res.redirect('/management/master-tenant/setup');
        }
        const creds = await tenantStore.updateTenantAdminCredentials(master.id, {
            admin_username: req.body.admin_username,
            admin_password: req.body.admin_password,
        });
        masterTenantService.bustOverviewCache();
        await tenantStore.auditLog({
            tenantId: master.id,
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'master_tenant_credentials_updated',
            details: { admin_username: creds.admin_username },
            ip: req.ip,
        });
        return res.redirect('/management/master-tenant?success=credentials');
    } catch (err) {
        return res.redirect(`/management/master-tenant?error=${encodeURIComponent(err.message)}`);
    }
});

router.post('/master-tenant/setup', async (req, res) => {
    try {
        const master = await tenantStore.ensureMasterTenant({
            name: req.body.name,
            owner_name: req.body.owner_name,
            owner_email: req.body.owner_email,
            owner_phone: req.body.owner_phone,
        });
        masterTenantService.bustOverviewCache();
        await tenantStore.auditLog({
            tenantId: master.id,
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'master_tenant_created',
            ip: req.ip,
        });
        return res.redirect('/management/master-tenant?success=created');
    } catch (err) {
        return res.redirect(`/management/master-tenant/setup?error=${encodeURIComponent(err.message)}`);
    }
});

function parseCustomerPageLimit(raw) {
    return parseInt(raw, 10) === 100 ? 100 : 50;
}

function parseCustomerIds(body) {
    const raw = body?.customer_ids ?? body?.['customer_ids[]'] ?? [];
    const arr = Array.isArray(raw) ? raw : [raw];
    return [...new Set(arr.map((id) => parseInt(id, 10)).filter((id) => Number.isFinite(id) && id > 0))].slice(0, 100);
}

const CUSTOMER_LIST_STATE_KEYS = ['sort', 'dir', 'copy_status', 'area', 'package', 'status', 'q'];

function customerListState(req) {
    const state = {};
    CUSTOMER_LIST_STATE_KEYS.forEach((key) => {
        const value = req.body?.[key] ?? req.query?.[key];
        if (value != null && value !== '') state[key] = String(value);
    });
    return state;
}

function childCustomersListUrl(childId, query = {}) {
    const params = new URLSearchParams({ tab: 'customers' });
    const page = parseInt(query.page, 10);
    const limit = parseCustomerPageLimit(query.limit);
    if (Number.isFinite(page) && page > 1) params.set('page', String(page));
    params.set('limit', String(limit));
    Object.entries(query).forEach(([key, value]) => {
        if (value == null || value === '' || key === 'tab' || key === 'page' || key === 'limit') return;
        params.set(key, String(value));
    });
    return `/management/master-tenant/children/${childId}?${params.toString()}`;
}

router.get('/master-tenant/children/:id', async (req, res) => {
    try {
        const master = await tenantStore.getMasterTenant();
        if (!master) {
            return res.redirect('/management/master-tenant/setup');
        }
        const child = await masterTenantService.getChildTenantById(req.params.id);
        if (!child) return res.status(404).send('Tenant child tidak ditemukan');

        const page = req.query.page || 1;
        const limit = parseCustomerPageLimit(req.query.limit);
        const tab = req.query.tab === 'invoices' ? 'invoices' : 'customers';
        const period = tenantStore.resolveStatsPeriod({
            month: req.query.month,
            year: req.query.year,
        });
        const usage = await tenantStore.getTenantStats(child.id, {
            month: period.month,
            year: period.year,
            periodFilter: true,
        });
        const customers = tab === 'customers'
            ? await masterTenantService.getChildCustomers(child.id, { page, limit, query: req.query })
            : null;
        const invoices = tab === 'invoices'
            ? await masterTenantService.getChildInvoices(child.id, { page })
            : null;
        const copyStats = customers
            ? { copied: customers.copiedTotal }
            : await masterTenantService.getChildCopyStats(child.id);

        res.render('platform/master-tenant/child', {
            title: `${child.name} — Master Tenant`,
            master,
            child,
            usage,
            tab,
            customers,
            invoices,
            copyStats,
            flash: req.query,
            listLimit: limit,
            period,
            ...tenantUrlContext(child.subdomain),
            adminName: req.session.platformAdminName,
        });
    } catch (err) {
        console.error('[platform] master tenant child:', err);
        res.status(500).send('Error loading child tenant');
    }
});

router.post('/master-tenant/children/:id/customers/:customerId/copy', async (req, res) => {
    const childId = parseInt(req.params.id, 10);
    const customerId = parseInt(req.params.customerId, 10);
    const wantsJson = String(req.get('Accept') || '').includes('application/json')
        || req.xhr
        || req.query.format === 'json';

    const fail = (status, message, extra = {}) => {
        if (wantsJson) {
            return res.status(status).json({ success: false, message, ...extra });
        }
        return res.redirect(childCustomersListUrl(childId, {
            ...customerListState(req),
            error: message,
            limit: req.query.limit || req.body?.limit,
            page: req.query.page || req.body?.page,
        }));
    };

    try {
        const master = await tenantStore.getMasterTenant();
        if (!master) {
            return fail(400, 'Master tenant belum dibuat.');
        }
        if (!Number.isFinite(childId) || !Number.isFinite(customerId)) {
            return fail(400, 'Parameter tidak valid.');
        }
        const child = await masterTenantService.getChildTenantById(childId);
        if (!child) return fail(404, 'Tenant child tidak ditemukan.');

        const copyService = require('../config/platform/masterCustomerCopyService');
        const result = await copyService.copyCustomerFromTenant(childId, customerId, {
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
        });
        await tenantStore.auditLog({
            tenantId: master.id,
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'master_customer_copied',
            details: result,
            ip: req.ip,
        });
        masterTenantService.bustOverviewCache();

        if (wantsJson) {
            return res.json({
                success: true,
                message: 'Pelanggan berhasil disalin ke master tenant.',
                data: result,
            });
        }
        return res.redirect(childCustomersListUrl(childId, {
            ...customerListState(req),
            copied: 1,
            limit: req.query.limit || req.body?.limit,
            page: req.query.page || req.body?.page,
        }));
    } catch (err) {
        if (err.code === 'ALREADY_COPIED') {
            return fail(409, err.message, { code: err.code });
        }
        console.error('[platform] copy customer to master:', err);
        return fail(500, err.message || 'Gagal menyalin pelanggan.');
    }
});

router.post('/master-tenant/children/:id/customers/copy-selected', async (req, res) => {
    const childId = parseInt(req.params.id, 10);
    const ids = parseCustomerIds(req.body);
    const limit = parseCustomerPageLimit(req.body?.limit || req.query.limit);
    const page = req.body?.page || req.query.page;
    const listState = customerListState(req);

    const fail = (message) => {
        return res.redirect(childCustomersListUrl(childId, { ...listState, error: message, limit, page }));
    };

    try {
        const master = await tenantStore.getMasterTenant();
        if (!master) return fail('Master tenant belum dibuat.');
        if (!Number.isFinite(childId)) return fail('Parameter tidak valid.');
        if (!ids.length) return fail('Pilih minimal satu pelanggan untuk di-copy.');

        const child = await masterTenantService.getChildTenantById(childId);
        if (!child) return fail('Tenant child tidak ditemukan.');

        const copyService = require('../config/platform/masterCustomerCopyService');
        let copied = 0;
        let skipped = 0;
        let failed = 0;
        const errors = [];

        for (const customerId of ids) {
            try {
                const result = await copyService.copyCustomerFromTenant(childId, customerId, {
                    actorType: 'SuperAdmin',
                    actorId: req.session.platformAdminId,
                });
                copied += 1;
                await tenantStore.auditLog({
                    tenantId: master.id,
                    actorType: 'SuperAdmin',
                    actorId: req.session.platformAdminId,
                    action: 'master_customer_copied',
                    details: result,
                    ip: req.ip,
                });
            } catch (err) {
                if (err.code === 'ALREADY_COPIED') {
                    skipped += 1;
                } else {
                    failed += 1;
                    errors.push(`#${customerId}: ${err.message}`);
                    console.error('[platform] bulk copy customer:', err);
                }
            }
        }

        masterTenantService.bustOverviewCache();
        const flash = { ...listState, copied, skipped, failed, limit, page };
        if (failed && errors.length) {
            flash.error = errors.slice(0, 3).join(' | ');
        }
        return res.redirect(childCustomersListUrl(childId, flash));
    } catch (err) {
        console.error('[platform] bulk copy to master:', err);
        return fail(err.message || 'Gagal menyalin pelanggan.');
    }
});

router.post('/master-tenant/children/:id/customers/:customerId/cancel', async (req, res) => {
    const childId = parseInt(req.params.id, 10);
    const customerId = parseInt(req.params.customerId, 10);
    const wantsJson = String(req.get('Accept') || '').includes('application/json')
        || req.xhr
        || req.query.format === 'json';

    const fail = (status, message, extra = {}) => {
        if (wantsJson) {
            return res.status(status).json({ success: false, message, ...extra });
        }
        return res.redirect(childCustomersListUrl(childId, {
            ...customerListState(req),
            error: message,
            limit: req.query.limit || req.body?.limit,
            page: req.query.page || req.body?.page,
        }));
    };

    try {
        const master = await tenantStore.getMasterTenant();
        if (!master) return fail(400, 'Master tenant belum dibuat.');
        if (!Number.isFinite(childId) || !Number.isFinite(customerId)) {
            return fail(400, 'Parameter tidak valid.');
        }
        const child = await masterTenantService.getChildTenantById(childId);
        if (!child) return fail(404, 'Tenant child tidak ditemukan.');

        const copyService = require('../config/platform/masterCustomerCopyService');
        const result = await copyService.cancelCustomerCopy(childId, customerId, {
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
        });
        await tenantStore.auditLog({
            tenantId: master.id,
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'master_customer_copy_cancelled',
            details: result,
            ip: req.ip,
        });
        masterTenantService.bustOverviewCache();

        if (wantsJson) {
            return res.json({
                success: true,
                message: 'Salinan pelanggan di master tenant dibatalkan. Data tenant sumber tidak diubah.',
                data: result,
            });
        }
        return res.redirect(childCustomersListUrl(childId, {
            ...customerListState(req),
            cancelled: 1,
            limit: req.query.limit || req.body?.limit,
            page: req.query.page || req.body?.page,
        }));
    } catch (err) {
        if (err.code === 'NOT_COPIED') {
            return fail(409, err.message, { code: err.code });
        }
        console.error('[platform] cancel customer copy:', err);
        return fail(500, err.message || 'Gagal membatalkan salinan.');
    }
});

router.post('/master-tenant/children/:id/customers/cancel-selected', async (req, res) => {
    const childId = parseInt(req.params.id, 10);
    const ids = parseCustomerIds(req.body);
    const limit = parseCustomerPageLimit(req.body?.limit || req.query.limit);
    const page = req.body?.page || req.query.page;
    const listState = customerListState(req);

    const fail = (message) => {
        return res.redirect(childCustomersListUrl(childId, { ...listState, error: message, limit, page }));
    };

    try {
        const master = await tenantStore.getMasterTenant();
        if (!master) return fail('Master tenant belum dibuat.');
        if (!Number.isFinite(childId)) return fail('Parameter tidak valid.');
        if (!ids.length) return fail('Pilih minimal satu pelanggan untuk dibatalkan salinannya.');

        const child = await masterTenantService.getChildTenantById(childId);
        if (!child) return fail('Tenant child tidak ditemukan.');

        const copyService = require('../config/platform/masterCustomerCopyService');
        let cancelled = 0;
        let cancelSkipped = 0;
        let cancelFailed = 0;
        const errors = [];

        for (const customerId of ids) {
            try {
                const result = await copyService.cancelCustomerCopy(childId, customerId, {
                    actorType: 'SuperAdmin',
                    actorId: req.session.platformAdminId,
                });
                cancelled += 1;
                await tenantStore.auditLog({
                    tenantId: master.id,
                    actorType: 'SuperAdmin',
                    actorId: req.session.platformAdminId,
                    action: 'master_customer_copy_cancelled',
                    details: result,
                    ip: req.ip,
                });
            } catch (err) {
                if (err.code === 'NOT_COPIED') {
                    cancelSkipped += 1;
                } else {
                    cancelFailed += 1;
                    errors.push(`#${customerId}: ${err.message}`);
                    console.error('[platform] bulk cancel customer copy:', err);
                }
            }
        }

        masterTenantService.bustOverviewCache();
        const flash = { ...listState, cancelled, cancelSkipped, cancelFailed, limit, page };
        if (cancelFailed && errors.length) {
            flash.error = errors.slice(0, 3).join(' | ');
        }
        return res.redirect(childCustomersListUrl(childId, flash));
    } catch (err) {
        console.error('[platform] bulk cancel copy:', err);
        return fail(err.message || 'Gagal membatalkan salinan.');
    }
});

module.exports = router;
