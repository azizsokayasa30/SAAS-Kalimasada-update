const express = require('express');
const router = express.Router();
const { adminAuth } = require('./adminAuth');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(exec);

const { getSettingsWithCache } = require('../config/settingsManager');
const { getVersionInfo, getVersionBadge } = require('../config/version-utils');
const { getRadiusConfigValue } = require('../config/radiusConfig');
const billingManager = require('../config/billing');
const cacheManager = require('../config/cacheManager');
const { resolveRequestTenantId } = require('../config/platform/tenantCache');
const { attachTenantAppSettings } = require('../config/platform/tenantAppSettings');
const sqlite3 = require('sqlite3').verbose();
const net = require('net');

router.use(attachTenantAppSettings);

const DASHBOARD_CACHE_TTL_MS = 45 * 1000;
const EMPTY_BILLING_STATS = {
  total_customers: 0, active_customers: 0, total_invoices: 0, paid_invoices: 0, unpaid_invoices: 0,
  total_revenue: 0, total_unpaid: 0, monthly_revenue: 0, voucher_revenue: 0, monthly_invoices: 0,
  paid_monthly_invoices: 0, unpaid_monthly_invoices: 0, monthly_unpaid: 0, monthly_total_tagihan: 0,
  monthly_belum_lunas_canonical: 0, monthly_lunas_canonical: 0, outstanding_unpaid_total: 0,
  outstanding_unpaid_count: 0, voucher_invoices: 0, paid_voucher_invoices: 0, unpaid_voucher_invoices: 0,
  voucher_unpaid: 0,
};

function resolveBestBillingDbPath() {
  const candidates = [
    path.join(process.cwd(), 'data', 'billing.db'),
    path.join(__dirname, '../data', 'billing.db'),
    path.join(__dirname, '../../data', 'billing.db')
  ];

  const existing = Array.from(new Set(candidates)).filter((p) => fs.existsSync(p));
  if (existing.length === 0) {
    return path.join(process.cwd(), 'data', 'billing.db');
  }

  // Prefer the largest DB file to avoid accidentally reading empty nested runtime DB.
  let best = existing[0];
  let bestSize = 0;
  for (const p of existing) {
    try {
      const sz = fs.statSync(p).size || 0;
      if (sz > bestSize) {
        best = p;
        bestSize = sz;
      }
    } catch (_) {}
  }
  return best;
}

function getJakartaDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jakarta',
    weekday: 'short',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric'
  }).formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    dayIndex: weekdayMap[map.weekday] ?? new Date(date).getDay(),
    day: parseInt(map.day, 10),
    month: parseInt(map.month, 10) - 1,
    year: parseInt(map.year, 10)
  };
}

function formatDashboardGreetingDate(date = new Date()) {
  const days = ['minggu', 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu'];
  const months = ['januari', 'februari', 'maret', 'april', 'mei', 'juni', 'juli', 'agustus', 'september', 'oktober', 'november', 'desember'];
  const { dayIndex, day, month, year } = getJakartaDateParts(date);
  return `hari ini ${days[dayIndex]}, ${day} ${months[month]} ${year}`;
}

function resolveDashboardUserName(req, settings = {}) {
  const sessionName = req.session.adminUsername || req.session.adminUser;
  if (sessionName && String(sessionName).trim()) {
    return String(sessionName).trim();
  }
  const fallback = settings.admin_display_name || settings.company_owner || settings.company_name;
  return (fallback && String(fallback).trim()) ? String(fallback).trim() : 'Admin';
}

function areaIdsForDashboard(req) {
  if (!(req.isAreaManager || req.session?.isAreaManager)) return null;
  return Array.isArray(req.areaManagerAreaIds) ? req.areaManagerAreaIds : [];
}

function dashboardCacheKey(req, suffix) {
  const tenantId = resolveRequestTenantId(req) ?? 'global';
  const areaIds = areaIdsForDashboard(req);
  const scope = areaIds == null
    ? 'all'
    : `am:${req.areaManagerId || req.session?.areaManagerId || '0'}`;
  return `dash:${tenantId}:${scope}:${suffix}`;
}

function customerAreaSql(alias, areaIds) {
  if (!Array.isArray(areaIds)) return { sql: '', params: [] };
  const scope = billingManager._sqlCustomerInAreaIds(alias, areaIds);
  return { sql: ` AND ${scope.clause}`, params: scope.params };
}

function withTimeout(promise, ms, label = 'timeout') {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label)), ms)),
  ]);
}

async function getCachedDashboardData(req, key, fetcher, ttl = DASHBOARD_CACHE_TTL_MS) {
  const cacheKey = dashboardCacheKey(req, key);
  const cached = cacheManager.get(cacheKey);
  if (cached != null) return cached;
  const value = await fetcher();
  cacheManager.set(cacheKey, value, ttl);
  return value;
}

function scheduleReconcilePortalPackageRequests(tenantId = null) {
  setImmediate(() => {
    billingManager.reconcilePortalPackageRequestsFulfilled(tenantId).catch((e) => {
      console.warn('[DASHBOARD] background reconcile:', e.message);
    });
  });
}

function loadDashboardRecentData(tenantId = null, areaIds = null) {
  return new Promise((resolve) => {
    const dbPath = resolveBestBillingDbPath();
    const db = new sqlite3.Database(dbPath);
    const now = new Date();
    const monthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    // Isolasi multi-tenant untuk data pelanggan/invoice (kolom tenant_id).
    const tScope = tenantId != null;
    const custArea = customerAreaSql('c', areaIds);
    const invArea = Array.isArray(areaIds)
      ? {
          sql: ` AND EXISTS (SELECT 1 FROM customers c WHERE c.id = i.customer_id AND ${billingManager._sqlCustomerInAreaIds('c', areaIds).clause})`,
          params: billingManager._sqlCustomerInAreaIds('c', areaIds).params,
        }
      : { sql: '', params: [] };
    const jobArea = Array.isArray(areaIds)
      ? {
          sql: ` AND EXISTS (SELECT 1 FROM customers c WHERE c.id = installation_jobs.customer_id AND ${billingManager._sqlCustomerInAreaIds('c', areaIds).clause})`,
          params: billingManager._sqlCustomerInAreaIds('c', areaIds).params,
        }
      : { sql: '', params: [] };
    const custTenantAnd = tScope ? ' AND c.tenant_id = ?' : '';
    const invTenantAnd = tScope ? ' AND i.tenant_id = ?' : '';
    const result = {
      recentCustomers: [],
      recentPaidInvoices: [],
      topAreas: [],
      newCustomersThisMonth: 0,
      customerTrend: [],
      operationalStats: {
        pendingInstallations: 0,
        pendingTroubleTickets: 0,
        employeesAttendedToday: 0,
      },
    };

    const finish = () => {
      db.close();
      resolve(result);
    };

    let pending = 7;
    const done = () => {
      pending -= 1;
      if (pending <= 0) finish();
    };

    db.all(
      `SELECT c.id, c.name, c.phone, c.area, c.status, c.join_date FROM customers c
       WHERE 1=1${tScope ? ' AND c.tenant_id = ?' : ''}${custArea.sql}
       ORDER BY datetime(COALESCE(c.join_date, '1970-01-01 00:00:00')) DESC, c.id DESC LIMIT 5`,
      [...(tScope ? [tenantId] : []), ...custArea.params],
      (err, rows) => {
        result.recentCustomers = err ? [] : (rows || []);
        done();
      }
    );

    db.all(
      `SELECT i.id, i.invoice_number, i.amount, i.payment_date, i.created_at,
              COALESCE(c.name, 'Pelanggan') as customer_name
       FROM invoices i LEFT JOIN customers c ON i.customer_id = c.id
       WHERE i.status = 'paid'${invTenantAnd}${invArea.sql}
       ORDER BY datetime(COALESCE(i.payment_date, i.created_at, '1970-01-01 00:00:00')) DESC, i.id DESC
       LIMIT 5`,
      [...(tScope ? [tenantId] : []), ...invArea.params],
      (err, rows) => {
        result.recentPaidInvoices = err ? [] : (rows || []);
        done();
      }
    );

    db.get(
      `SELECT COUNT(*) as cnt FROM customers c
       WHERE strftime('%Y-%m', COALESCE(c.join_date, c.created_at, datetime('now','localtime'))) = ?
         AND date(COALESCE(c.join_date, c.created_at)) <= date('now','localtime')${custTenantAnd}${custArea.sql}`,
      [monthStr, ...(tScope ? [tenantId] : []), ...custArea.params],
      (err, row) => {
        result.newCustomersThisMonth = (!err && row) ? (row.cnt || 0) : 0;
        done();
      }
    );

    const jobsTenantAnd = tScope ? ' AND tenant_id = ?' : '';
    const attTenantAnd = tScope ? ' AND tenant_id = ?' : '';

    db.get(
      `SELECT COUNT(*) AS cnt FROM installation_jobs
       WHERE LOWER(COALESCE(status, '')) IN ('scheduled', 'assigned', 'in_progress')${jobsTenantAnd}${jobArea.sql}`,
      [...(tScope ? [tenantId] : []), ...jobArea.params],
      (err, row) => {
        result.operationalStats.pendingInstallations = (!err && row) ? (row.cnt || 0) : 0;
        done();
      }
    );

    const areaInnerWhere = `WHERE 1=1${tScope ? ' AND c.tenant_id = ?' : ''}${custArea.sql}`;
    db.all(
      `SELECT area_name AS name, COUNT(*) AS count
       FROM (
         SELECT COALESCE(NULLIF(TRIM(ar.nama_area), ''), NULLIF(TRIM(c.area), '')) AS area_name
         FROM customers c
         LEFT JOIN areas ar ON ar.id = c.area_id
         ${areaInnerWhere}
       )
       WHERE area_name IS NOT NULL AND TRIM(area_name) != ''
       GROUP BY area_name COLLATE NOCASE
       ORDER BY COUNT(*) DESC, area_name COLLATE NOCASE ASC
       LIMIT 5`,
      [...(tScope ? [tenantId] : []), ...custArea.params],
      (err, rows) => {
        result.topAreas = err ? [] : (rows || []).map((row) => ({
          name: row.name,
          count: Number(row.count) || 0,
        }));
        done();
      }
    );

    const trendNow = new Date();
    const trendKeys = [];
    for (let i = 5; i >= 0; i -= 1) {
      const d = new Date(trendNow.getFullYear(), trendNow.getMonth() - i, 1);
      trendKeys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    }
    const trendLabels = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    db.all(
      `SELECT strftime('%Y-%m', c.join_date) AS ym,
              COUNT(*) AS added,
              SUM(CASE WHEN COALESCE(c.status, '') NOT IN ('active', 'suspended', 'isolir') THEN 1 ELSE 0 END) AS inactive
       FROM customers c
       WHERE date(c.join_date) <= date('now', 'localtime')${tScope ? ' AND c.tenant_id = ?' : ''}${custArea.sql}
       GROUP BY ym
       ORDER BY ym ASC`,
      [...(tScope ? [tenantId] : []), ...custArea.params],
      (err, rows) => {
        const ordered = err ? [] : (rows || []);
        let runningTotal = 0;
        let runningInactive = 0;
        let index = 0;
        result.customerTrend = err ? [] : trendKeys.map((key) => {
          while (index < ordered.length && String(ordered[index].ym) <= key) {
            runningTotal += Number(ordered[index].added) || 0;
            runningInactive += Number(ordered[index].inactive) || 0;
            index += 1;
          }
          const monthIndex = Number(key.slice(5, 7)) - 1;
          return {
            month: key,
            label: trendLabels[monthIndex] || key,
            total: runningTotal,
            inactive: runningInactive,
          };
        });
        done();
      }
    );

    db.get(
      `SELECT COUNT(DISTINCT employee_id) AS cnt FROM employee_attendance
       WHERE date = date('now', 'localtime') AND TRIM(COALESCE(status, '')) != ''${attTenantAnd}`,
      tScope ? [tenantId] : [],
      (err, row) => {
        result.operationalStats.employeesAttendedToday = (!err && row) ? (row.cnt || 0) : 0;
        done();
      }
    );
  });
}

function loadDashboardTroubleSummary(areaIds = null) {
  const _t = billingManager._tenantWhere();
  const troubleArea = Array.isArray(areaIds)
    ? {
        sql: ` AND EXISTS (
          SELECT 1 FROM customers c
          WHERE ${billingManager._sqlCustomerInAreaIds('c', areaIds).clause}
            AND (
              c.id = trouble_reports.customer_id
              OR (
                trouble_reports.customer_id IS NULL
                AND c.phone = trouble_reports.phone
                AND c.tenant_id = trouble_reports.tenant_id
              )
            )
        )`,
        params: billingManager._sqlCustomerInAreaIds('c', areaIds).params,
      }
    : { sql: '', params: [] };
  return new Promise((resolve) => {
    const dbPath = resolveBestBillingDbPath();
    const db = new sqlite3.Database(dbPath);
    db.get(
      `SELECT COUNT(*) AS cnt FROM trouble_reports
       WHERE LOWER(COALESCE(status, '')) IN ('open', 'pending', 'in_progress', 'baru')${_t.sql}${troubleArea.sql}`,
      [..._t.params, ...troubleArea.params],
      (err, countRow) => {
        const pending = (!err && countRow) ? (countRow.cnt || 0) : 0;
        db.all(
          `SELECT id, name, category, status, created_at FROM trouble_reports
           WHERE 1=1${_t.sql}${troubleArea.sql}
           ORDER BY datetime(COALESCE(created_at, '1970-01-01 00:00:00')) DESC LIMIT 5`,
          [..._t.params, ...troubleArea.params],
          (err2, rows) => {
            db.close();
            resolve({
              pendingTroubleTickets: pending,
              recentTickets: err2 ? [] : (rows || []),
            });
          }
        );
      }
    );
  });
}

function pickSidebarSettings(full = {}) {
  return {
    logo_filename: full.logo_filename || 'logo.png',
    company_header: full.company_header || full.company_name || 'Kalimasada Billing',
    company_name: full.company_name || full.company_header || 'Kalimasada Billing',
  };
}

function getLightSettingsForDashboard(req) {
  if (req.tenantSettings) {
    return pickSidebarSettings(req.tenantSettings);
  }
  if (req.tenant?.settings) {
    return pickSidebarSettings(req.tenant.settings);
  }
  return pickSidebarSettings(getSettingsWithCache());
}

async function loadDashboardOverviewData(req) {
  const tenantId = resolveRequestTenantId(req);
  const areaIds = areaIdsForDashboard(req);
  const statsOpts = { tenantId };
  if (areaIds != null) statsOpts.areaIds = areaIds;
  const [
    billingResult,
    portalReqResult,
    recentDataResult,
    troubleResult,
  ] = await Promise.allSettled([
    getCachedDashboardData(req, 'billing-stats', () => withTimeout(billingManager.getBillingStats(statsOpts), 12000, 'billing stats timeout')),
    withTimeout(billingManager.listPortalPackageRequestsPending(20, tenantId), 5000, 'portal requests timeout'),
    getCachedDashboardData(req, 'recent-data', () => loadDashboardRecentData(tenantId, areaIds), 30 * 1000),
    loadDashboardTroubleSummary(areaIds),
  ]);

  const billingStats = billingResult.status === 'fulfilled' ? billingResult.value : EMPTY_BILLING_STATS;
  const portalPackageRequests = portalReqResult.status === 'fulfilled' ? portalReqResult.value : [];
  const recentData = recentDataResult.status === 'fulfilled' ? recentDataResult.value : {};
  const troubleData = troubleResult.status === 'fulfilled' ? troubleResult.value : {};

  if (billingResult.status === 'rejected') {
    console.warn('⚠️ [DASHBOARD] Billing stats:', billingResult.reason?.message || billingResult.reason);
  }

  return {
    billingStats: billingStats || EMPTY_BILLING_STATS,
    portalPackageRequests: portalPackageRequests || [],
    recentCustomers: recentData.recentCustomers || [],
    recentPaidInvoices: recentData.recentPaidInvoices || [],
    topAreas: recentData.topAreas || [],
    recentTickets: troubleData.recentTickets || [],
    newCustomersThisMonth: recentData.newCustomersThisMonth || 0,
    customerTrend: recentData.customerTrend || [],
    operationalStats: {
      pendingInstallations: recentData.operationalStats?.pendingInstallations || 0,
      pendingTroubleTickets: troubleData.pendingTroubleTickets || 0,
      employeesAttendedToday: recentData.operationalStats?.employeesAttendedToday || 0,
    },
  };
}

// GET: Dashboard admin — shell cepat; data statistik via /dashboard/api/overview (AJAX).
router.get('/dashboard', adminAuth, (req, res) => {
  const settings = getLightSettingsForDashboard(req);
  scheduleReconcilePortalPackageRequests(resolveRequestTenantId(req));

  res.render('adminDashboard', {
    title: 'Dashboard Admin',
    page: 'dashboard',
    deferStatsLoad: true,
    settings,
    versionInfo: getVersionInfo(),
    versionBadge: getVersionBadge(),
    billingStats: EMPTY_BILLING_STATS,
    recentCustomers: [],
    recentPaidInvoices: [],
    recentTickets: [],
    newCustomersThisMonth: 0,
    operationalStats: { pendingInstallations: 0, pendingTroubleTickets: 0, employeesAttendedToday: 0 },
    portalPackageRequests: [],
    adminNotifBadgeTotal: 0,
    dashboardGreetingUser: resolveDashboardUserName(req, settings),
    dashboardGreetingDate: formatDashboardGreetingDate(),
  });
});

router.get('/dashboard/api/overview', adminAuth, async (req, res) => {
  try {
    const cacheKey = dashboardCacheKey(req, 'overview-json');
    const cached = cacheManager.get(cacheKey);
    if (cached) {
      return res.json({ success: true, cached: true, ...cached });
    }
    const data = await loadDashboardOverviewData(req);
    cacheManager.set(cacheKey, data, 30 * 1000);
    return res.json({ success: true, cached: false, ...data });
  } catch (err) {
    console.error('[DASHBOARD] overview API:', err);
    return res.status(500).json({ success: false, message: err.message || 'Gagal memuat data dashboard' });
  }
});

/** Status Baileys per-tenant untuk banner dashboard (tidak di-cache lama). */
router.get('/dashboard/api/baileys-status', adminAuth, async (req, res) => {
  try {
    const tenantId = resolveRequestTenantId(req);
    if (!tenantId) {
      return res.json({ success: true, applicable: false, alert: null });
    }
    const registry = require('../config/baileys-session-registry');
    const alert = await registry.getDashboardAlertForTenant(tenantId);
    // Jangan auto-connect Baileys dari dashboard — memicu decrypt storm & HTTP 502.
    // Connect hanya dari halaman WhatsApp Settings (manual).
    return res.json({
      success: true,
      applicable: !!alert,
      alert: alert && !alert.connected ? alert : (alert && alert.connected ? { ...alert, message: null } : null)
    });
  } catch (err) {
    console.error('[DASHBOARD] baileys-status:', err);
    return res.status(500).json({ success: false, message: err.message || 'Gagal cek status Baileys' });
  }
});

function probeTcp(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

function paymentGatewayStatus(config) {
  const activeName = config && config.active;
  const gateway = activeName && config[activeName];
  if (!gateway || !gateway.enabled) {
    return { state: 'off', label: 'Nonaktif' };
  }
  const ready = Boolean(gateway.server_key || gateway.api_key || gateway.private_key);
  if (!ready) return { state: 'unknown', label: 'Belum diatur' };
  return { state: 'online', label: 'Aktif' };
}

async function radiusEngineStatus() {
  try {
    const { getRadiusConnection } = require('../config/radiusSQLite');
    const conn = await Promise.race([
      getRadiusConnection(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000)),
    ]);
    await conn.execute('SELECT 1 AS ok');
    return { state: 'online', label: 'Online' };
  } catch (err) {
    return { state: 'off', label: 'Offline' };
  }
}

function loadTenantRouters(tenantId) {
  return new Promise((resolve) => {
    const db = new sqlite3.Database(resolveBestBillingDbPath());
    const sql = tenantId != null
      ? 'SELECT nas_ip, port FROM routers WHERE tenant_id = ? AND TRIM(COALESCE(nas_ip, "")) != "" ORDER BY id LIMIT 8'
      : 'SELECT nas_ip, port FROM routers WHERE TRIM(COALESCE(nas_ip, "")) != "" ORDER BY id LIMIT 8';
    db.all(sql, tenantId != null ? [tenantId] : [], (err, rows) => {
      db.close();
      resolve(err ? [] : (rows || []));
    });
  });
}

async function mikrotikLinkStatus(tenantId) {
  const routers = await loadTenantRouters(tenantId);
  if (!routers.length) return { state: 'unknown', label: 'Tidak tersedia' };
  const checks = await Promise.all(routers.map((router) => {
    const port = parseInt(router.port, 10) || 8728;
    return probeTcp(router.nas_ip, port, 1500);
  }));
  const up = checks.filter(Boolean).length;
  if (up === routers.length) return { state: 'online', label: 'Online' };
  if (up === 0) return { state: 'off', label: 'Offline' };
  return { state: 'warn', label: `${up}/${routers.length}` };
}

router.get('/dashboard/api/system-status', adminAuth, async (req, res) => {
  try {
    const tenantId = resolveRequestTenantId(req);
    const cacheKey = dashboardCacheKey(req, 'system-status');
    const cached = cacheManager.get(cacheKey);
    if (cached) return res.json({ success: true, cached: true, ...cached });

    const { getPaymentGatewayConfig } = require('../config/paymentGatewayConfig');
    const [paymentConfig, radius, mikrotik] = await Promise.all([
      getPaymentGatewayConfig().catch(() => null),
      radiusEngineStatus(),
      mikrotikLinkStatus(tenantId),
    ]);
    const payload = {
      payment: paymentGatewayStatus(paymentConfig),
      radius,
      mikrotik,
    };
    cacheManager.set(cacheKey, payload, 30 * 1000);
    return res.json({ success: true, cached: false, ...payload });
  } catch (err) {
    console.error('[DASHBOARD] system-status:', err);
    return res.status(500).json({ success: false, message: err.message || 'Gagal cek status sistem' });
  }
});

// Halaman penuh pusat notifikasi admin
router.get('/dashboard/notifications', adminAuth, async (req, res) => {
  try {
    const tenantId = resolveRequestTenantId(req);
    const settings = req.tenantSettings || getLightSettingsForDashboard(req);
    try {
      await billingManager.reconcilePortalPackageRequestsFulfilled(tenantId);
    } catch (e) {
      console.warn('⚠️ [NOTIF PAGE] reconcile portal package requests:', e.message);
    }
    const lim = 200;
    const [feed, badge, portalPending] = await Promise.all([
      billingManager.getAdminUnifiedNotificationFeed(lim, tenantId),
      billingManager.getAdminNotificationBadgeCount(tenantId),
      billingManager.countPortalPackageRequestsPending(tenantId).catch(() => 0),
    ]);
    return res.render('admin/notifications-center', {
      title: 'Pusat notifikasi',
      page: 'dashboard',
      settings: settings || {},
      notifItems: feed.items || [],
      adminNotifBadgeTotal: badge || 0,
      portalPending: portalPending || 0,
    });
  } catch (err) {
    console.error('[NOTIF PAGE]', err);
    return res.status(500).send('Gagal memuat pusat notifikasi');
  }
});

router.get('/dashboard/api/notifications', adminAuth, async (req, res) => {
  try {
    const tenantId = resolveRequestTenantId(req);
    try {
      await billingManager.reconcilePortalPackageRequestsFulfilled(tenantId);
    } catch (e) {
      console.warn('⚠️ [DASHBOARD API] reconcile portal package requests:', e.message);
    }
    const lim = Math.min(200, Math.max(10, parseInt(req.query.limit, 10) || 50));
    const [feed, badge, portalPending] = await Promise.all([
      billingManager.getAdminUnifiedNotificationFeed(lim, tenantId),
      billingManager.getAdminNotificationBadgeCount(tenantId),
      billingManager.countPortalPackageRequestsPending(tenantId).catch(() => 0),
    ]);
    return res.json({
      success: true,
      items: feed.items || [],
      badge: badge || 0,
      portalPending: portalPending || 0,
    });
  } catch (err) {
    console.error('[DASHBOARD API] notifications', err);
    return res.status(500).json({ success: false, message: 'Gagal memuat notifikasi' });
  }
});

/** Badge + stamp tanpa reconcile — untuk update realtime. */
router.get('/dashboard/api/notifications/pulse', adminAuth, async (req, res) => {
  try {
    if (String(process.env.SKIP_SIDEBAR_BADGES || '').trim() === '1') {
      return res.json({ success: true, badge: 0, stamp: '', paused: true });
    }
    const tenantId = resolveRequestTenantId(req);
    const pulse = await billingManager.getAdminNotificationPulse(tenantId);
    return res.json({
      success: true,
      badge: pulse.badge || 0,
      stamp: pulse.stamp || ''
    });
  } catch (err) {
    console.error('[DASHBOARD API] notifications pulse', err);
    return res.status(500).json({ success: false, message: 'Gagal memuat badge notifikasi' });
  }
});

/** SSE: dorong klien segera setelah notifikasi baru masuk. */
router.get('/dashboard/api/notifications/stream', adminAuth, (req, res) => {
  if (String(process.env.SKIP_SIDEBAR_BADGES || '').trim() === '1') {
    res.status(204).end();
    return;
  }
  try {
    if (req.socket) {
      req.socket.setTimeout(0);
      req.socket.setNoDelay(true);
    }
  } catch (_) {}
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  res.write(': connected\n\n');

  const { subscribeAdminNotifications } = require('../config/adminNotificationBus');
  const send = (event, payload) => {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload || {})}\n\n`);
      if (typeof res.flush === 'function') res.flush();
    } catch (_) {}
  };
  const unsub = subscribeAdminNotifications(() => send('notif', { ok: true, at: Date.now() }));
  const heartbeat = setInterval(() => send('ping', { t: Date.now() }), 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    try { unsub(); } catch (_) {}
  });
});

/** Hapus/bersihkan notifikasi admin (baca + permintaan paket pending → dismissed). */
router.post('/dashboard/api/notifications/clear', adminAuth, async (req, res) => {
  try {
    const dismissPortal = req.body && req.body.dismissPortal === false ? false : true;
    const summary = await billingManager.clearAdminUiNotifications({ dismissPortalRequests: dismissPortal });
    return res.json({ success: true, summary });
  } catch (err) {
    console.error('[DASHBOARD API] notifications/clear', err);
    return res.status(500).json({ success: false, message: 'Gagal membersihkan notifikasi' });
  }
});

// GET: System Information API
router.get('/dashboard/api/system-info', adminAuth, async (req, res) => {
  try {
    const hostname = os.hostname();
    const platform = os.platform();
    const arch = os.arch();
    const cpus = os.cpus();
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const uptime = os.uptime();
    
    // Get CPU load averages (Linux only)
    let loadAvg = [0, 0, 0];
    try {
      if (platform === 'linux') {
        const { stdout } = await execAsync('cat /proc/loadavg');
        const parts = stdout.trim().split(' ');
        loadAvg = [parseFloat(parts[0]), parseFloat(parts[1]), parseFloat(parts[2])];
      }
    } catch (e) {
      console.warn('Could not get load average:', e.message);
    }
    
    // Get running processes count
    let processCount = 0;
    try {
      if (platform === 'linux') {
        const { stdout } = await execAsync('ps aux | wc -l');
        processCount = parseInt(stdout.trim()) - 1; // Subtract header line
      }
    } catch (e) {
      console.warn('Could not get process count:', e.message);
    }
    
    // Get CPU usage percentage - using /proc/stat method (more accurate)
    let cpuUsage = 0;
    try {
      // Read /proc/stat twice with small delay to calculate actual CPU usage
      const { stdout: stat1 } = await execAsync("cat /proc/stat | head -1");
      await new Promise(resolve => setTimeout(resolve, 100)); // Wait 100ms
      const { stdout: stat2 } = await execAsync("cat /proc/stat | head -1");
      
      const parseStat = (line) => {
        const parts = line.trim().split(/\s+/);
        return {
          user: parseInt(parts[1]) || 0,
          nice: parseInt(parts[2]) || 0,
          system: parseInt(parts[3]) || 0,
          idle: parseInt(parts[4]) || 0,
          iowait: parseInt(parts[5]) || 0,
          irq: parseInt(parts[6]) || 0,
          softirq: parseInt(parts[7]) || 0
        };
      };
      
      const cpu1 = parseStat(stat1);
      const cpu2 = parseStat(stat2);
      
      const total1 = cpu1.user + cpu1.nice + cpu1.system + cpu1.idle + cpu1.iowait + cpu1.irq + cpu1.softirq;
      const total2 = cpu2.user + cpu2.nice + cpu2.system + cpu2.idle + cpu2.iowait + cpu2.irq + cpu2.softirq;
      
      const idle1 = cpu1.idle;
      const idle2 = cpu2.idle;
      
      const totalIdle = idle2 - idle1;
      const total = total2 - total1;
      
      if (total > 0) {
        cpuUsage = Math.round(((total - totalIdle) / total) * 100);
        cpuUsage = Math.max(0, Math.min(100, cpuUsage)); // Clamp between 0-100
      }
    } catch (e) {
      // Fallback: use load average as percentage of CPU cores
      // Load average of 1.0 on 4 cores = 25% usage
      const cpuCount = cpus.length;
      if (cpuCount > 0 && loadAvg[0] > 0) {
        cpuUsage = Math.min(Math.round((loadAvg[0] / cpuCount) * 100), 100);
      }
      console.warn('Using load average for CPU usage:', cpuUsage + '%');
    }
    
    // Get disk usage
    const diskUsage = [];
    try {
      if (platform === 'linux') {
        const { stdout } = await execAsync("df -h | grep -E '^/dev/' | awk '{print $2,$3,$4,$5,$6}'");
        const lines = stdout.trim().split('\n');
        for (const line of lines) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 5) {
            const total = parseSize(parts[0]);
            const used = parseSize(parts[1]);
            const available = parseSize(parts[2]);
            const percent = parseInt(parts[3].replace('%', ''));
            const mount = parts.slice(4).join(' '); // Handle mount paths with spaces
            
            // Get filesystem type
            let fsType = 'ext4';
            try {
              const { stdout: fsTypeOut } = await execAsync(`df -T "${mount}" 2>/dev/null | tail -1 | awk '{print $2}'`);
              fsType = fsTypeOut.trim() || 'ext4';
            } catch (e) {
              // Use default
            }
            
            diskUsage.push({
              mounted: mount,
              total: total,
              used: used,
              free: available,
              percent: percent,
              type: fsType
            });
          }
        }
      }
    } catch (e) {
      console.warn('Could not get disk usage:', e.message);
    }
    
    // Get network interfaces
    const networkInterfaces = [];
    try {
      const interfaces = os.networkInterfaces();
      for (const [name, addrs] of Object.entries(interfaces)) {
        if (!addrs) continue;
        // Skip loopback interface
        if (name === 'lo') continue;
        
        const ipv4 = addrs.find(addr => addr.family === 'IPv4');
        const ipv6 = addrs.filter(addr => addr.family === 'IPv6');
        
        if (ipv4) {
          // Try to get interface speed (Linux only)
          let interfaceSpeed = 'N/A';
          try {
            if (platform === 'linux') {
              const { stdout: speedOut } = await execAsync(`cat /sys/class/net/${name}/speed 2>/dev/null || echo "N/A"`);
              const speed = speedOut.trim();
              if (speed && speed !== 'N/A' && !isNaN(speed)) {
                interfaceSpeed = speed + 'Mb/s';
              }
            }
          } catch (e) {
            // Use default
          }
          
          networkInterfaces.push({
            name: name,
            type: 'Ethernet',
            interfaceSpeed: interfaceSpeed,
            ipv4: ipv4.address,
            ipv6: ipv6.map(addr => addr.address),
            netmask: ipv4.netmask,
            broadcast: calculateBroadcast(ipv4.address, ipv4.netmask),
            active: true
          });
        }
      }
    } catch (e) {
      console.warn('Could not get network interfaces:', e.message);
    }
    
    // Get kernel version
    let kernel = 'N/A';
    try {
      if (platform === 'linux') {
        const { stdout } = await execAsync('uname -r');
        kernel = stdout.trim();
      }
    } catch (e) {
      console.warn('Could not get kernel version:', e.message);
    }
    
    // Get OS version
    let osVersion = 'N/A';
    try {
      if (platform === 'linux') {
        const { stdout } = await execAsync('lsb_release -d 2>/dev/null | cut -f2 || cat /etc/os-release | grep PRETTY_NAME | cut -d "=" -f2 | tr -d \'"\'');
        osVersion = stdout.trim() || 'Linux';
      }
    } catch (e) {
      osVersion = platform;
    }
    
    // Format uptime
    const days = Math.floor(uptime / 86400);
    const hours = Math.floor((uptime % 86400) / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    const uptimeFormatted = `${days}d ${hours}h ${minutes}m`;
    
    // Get version info
    const versionInfo = getVersionInfo();
    
    const systemInfo = {
      hostname: hostname,
      os: osVersion,
      kernel: kernel,
      platform: platform,
      arch: arch,
      cpu: {
        model: cpus[0]?.model || 'Unknown',
        cores: cpus.length,
        usage: Math.round(cpuUsage),
        loadAvg: {
          '1min': loadAvg[0].toFixed(2),
          '5min': loadAvg[1].toFixed(2),
          '15min': loadAvg[2].toFixed(2)
        }
      },
      memory: {
        total: totalMem,
        used: usedMem,
        free: freeMem,
        cached: 0, // Would need more complex parsing
        percent: Math.round((usedMem / totalMem) * 100)
      },
      virtualMemory: {
        total: totalMem, // Simplified
        used: 0,
        percent: 0
      },
      disk: diskUsage,
      network: networkInterfaces,
      processes: processCount,
      uptime: uptime,
      uptimeFormatted: uptimeFormatted,
      time: new Date().toLocaleString('id-ID', { 
        weekday: 'long', 
        year: 'numeric', 
        month: 'long', 
        day: 'numeric', 
        hour: '2-digit', 
        minute: '2-digit' 
      }),
      version: versionInfo.version || 'N/A',
      // Disk I/O - get from /proc/diskstats
      diskIO: await getDiskIO(),
      // Network I/O - get from /proc/net/dev
      networkIO: await getNetworkIO()
    };
    
    res.json({ success: true, data: systemInfo });
  } catch (error) {
    console.error('Error getting system info:', error);
    console.error('Error stack:', error.stack);
    res.status(500).json({ 
      success: false, 
      message: error.message,
      error: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
});

// Helper function to parse size strings like "20G", "500M"
function parseSize(sizeStr) {
  const units = { 'K': 1024, 'M': 1024*1024, 'G': 1024*1024*1024, 'T': 1024*1024*1024*1024 };
  const match = sizeStr.match(/^([\d.]+)([KMGT])?/i);
  if (!match) return 0;
  const value = parseFloat(match[1]);
  const unit = (match[2] || '').toUpperCase();
  return Math.round(value * (units[unit] || 1));
}

// Helper function to calculate broadcast address
function calculateBroadcast(ip, netmask) {
  const ipParts = ip.split('.').map(Number);
  const maskParts = netmask.split('.').map(Number);
  const broadcast = ipParts.map((part, i) => part | (~maskParts[i] & 255));
  return broadcast.join('.');
}

// Get Disk I/O statistics
async function getDiskIO() {
  try {
    if (os.platform() === 'linux') {
      // Read /proc/diskstats - format: major minor name reads reads_merged reads_sectors reads_ms writes writes_merged writes_sectors writes_ms
      const { stdout } = await execAsync("cat /proc/diskstats | grep -E 'sd[a-z] |nvme|vd[a-z] ' | head -1");
      const parts = stdout.trim().split(/\s+/);
      if (parts.length >= 14) {
        // sectors_read = parts[5], sectors_written = parts[9]
        // Each sector is typically 512 bytes
        const sectorsRead = parseInt(parts[5]) || 0;
        const sectorsWritten = parseInt(parts[9]) || 0;
        const bytesRead = sectorsRead * 512;
        const bytesWritten = sectorsWritten * 512;
        // Convert to MiB
        return {
          read: Math.round(bytesRead / 1024 / 1024),
          write: Math.round(bytesWritten / 1024 / 1024)
        };
      }
    }
  } catch (e) {
    console.warn('Could not get disk I/O:', e.message);
  }
  return { read: 0, write: 0 };
}

// Get Network I/O statistics
async function getNetworkIO() {
  try {
    if (os.platform() === 'linux') {
      // Read /proc/net/dev - get total RX and TX bytes
      const { stdout } = await execAsync("cat /proc/net/dev | grep -E 'eth|ens|enp|wlan' | awk '{rx+=$2; tx+=$10} END {print rx, tx}'");
      const parts = stdout.trim().split(/\s+/);
      if (parts.length >= 2) {
        const bytesRx = parseInt(parts[0]) || 0;
        const bytesTx = parseInt(parts[1]) || 0;
        // Convert to Mbps (assuming this is total since boot, we'd need delta for real-time)
        // For now, return as is - client will calculate delta
        return {
          rx: Math.round((bytesRx / 1024 / 1024) * 8), // Convert to Mbps
          tx: Math.round((bytesTx / 1024 / 1024) * 8)
        };
      }
    }
  } catch (e) {
    console.warn('Could not get network I/O:', e.message);
  }
  return { rx: 0, tx: 0 };
}

router.get('/dashboard/api/mrtg', adminAuth, async (req, res) => {
  try {
    const nms = require('../config/platform/nmsService');
    const tenantId = resolveRequestTenantId(req) || req.session?.tenantId || null;
    const data = await nms.loadTenantGraphs(tenantId, req.query.range);
    return res.json(data);
  } catch (err) {
    console.error('[DASHBOARD] mrtg:', err);
    return res.json({ success: false, graphs: [], message: 'Gagal memuat graph MRTG' });
  }
});

module.exports = router;
