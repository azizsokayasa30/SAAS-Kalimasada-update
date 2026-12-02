'use strict';

const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const tenantStore = require('../config/platform/tenantStore');
const platformFinanceService = require('../config/platform/platformFinanceService');
const platformFinanceBackup = require('../config/platform/platformFinanceBackup');
const { platformAuth } = require('../middleware/platformAuth');
const { formatRupiah } = require('../config/platform/formatRupiah');
const financeViewHelpers = require('../config/platform/financeViewHelpers');

const router = express.Router();

const restoreUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 },
    fileFilter(req, file, cb) {
        const name = String(file.originalname || '').toLowerCase();
        if (name.endsWith('.json')) cb(null, true);
        else cb(new Error('Hanya file JSON backup yang diizinkan'));
    },
});

router.use(platformAuth);

router.use((req, res, next) => {
    res.locals.formatRupiah = formatRupiah;
    res.locals.fin = financeViewHelpers;
    next();
});

router.get('/', (req, res) => res.redirect('/management/finance/payments'));

function parsePagination(query) {
    const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
    const limit = 50;
    return { page, limit, offset: (page - 1) * limit };
}

function flashFromQuery(query) {
    return {
        success: query.success || null,
        error: query.error ? String(query.error) : null,
        count: query.count || null,
    };
}

function safeReturnTo(path) {
    const p = String(path || '/management/finance/backup');
    if (p.startsWith('/management/finance')) return p;
    return '/management/finance/backup';
}

function financeLocals(req, extra = {}) {
    const returnPath = `${req.baseUrl || '/management/finance'}${req.path || ''}`.split('?')[0];
    const section = String(extra.financeSection || '');
    const needsBackups = section === 'backup' || String(req.path || '').includes('backup');
    return {
        backups: needsBackups ? platformFinanceBackup.listFinanceBackups() : [],
        financeReturnTo: returnPath,
        adminName: req.session.platformAdminName,
        ...extra,
    };
}

// ── Backup & Restore ──
router.get('/backup', (req, res) => {
    res.render('platform/finance/backup', financeLocals(req, {
        title: 'Backup & Restore Finance',
        active: 'finance-backup',
        financeSection: 'backup',
        flash: flashFromQuery(req.query),
    }));
});

router.get('/backup/download', async (req, res) => {
    try {
        const { payload, filename } = await platformFinanceBackup.exportFinanceBackup();
        await tenantStore.auditLog({
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'platform_finance_backup',
            details: {
                filename,
                tenant_invoice_count: payload.tenant_invoice_count,
                income_count: payload.income_count,
                expense_count: payload.expense_count,
            },
            ip: req.ip,
        });
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(JSON.stringify(payload, null, 2));
    } catch (err) {
        console.error('[finance] backup:', err);
        const back = safeReturnTo(req.query.return_to);
        res.redirect(`${back}?error=${encodeURIComponent(err.message)}`);
    }
});

router.get('/backup/file/:filename', async (req, res) => {
    try {
        const full = platformFinanceBackup.getBackupFilePath(req.params.filename);
        res.download(full);
    } catch (err) {
        res.status(404).send(err.message);
    }
});

router.post('/backup/restore', (req, res) => {
    restoreUpload.single('backup_file')(req, res, async (uploadErr) => {
        const back = safeReturnTo(req.body.return_to);
        try {
            if (uploadErr) {
                return res.redirect(`${back}?error=${encodeURIComponent(uploadErr.message)}`);
            }
            if (!req.file) {
                return res.redirect(`${back}?error=${encodeURIComponent('Pilih file backup JSON terlebih dahulu')}`);
            }

            let payload;
            try {
                payload = platformFinanceBackup.validateBackupPayload(JSON.parse(req.file.buffer.toString('utf8')));
            } catch (parseErr) {
                return res.redirect(`${back}?error=${encodeURIComponent(parseErr.message)}`);
            }

            const mode = req.body.mode === 'merge' ? 'merge' : 'replace';
            const result = await platformFinanceBackup.restoreFinanceBackup(payload, { mode });

            await tenantStore.auditLog({
                actorType: 'SuperAdmin',
                actorId: req.session.platformAdminId,
                action: 'platform_finance_restore',
                details: { mode, ...result },
                ip: req.ip,
            });

            res.redirect(`${back}?success=restored&count=${result.restored_invoices}`);
        } catch (err) {
            console.error('[finance] restore upload:', err);
            res.redirect(`${back}?error=${encodeURIComponent(err.message)}`);
        }
    });
});

router.post('/backup/restore/:filename', async (req, res) => {
    const back = safeReturnTo(req.body.return_to);
    try {
        const payload = platformFinanceBackup.readBackupFile(req.params.filename);
        const mode = req.body.mode === 'merge' ? 'merge' : 'replace';
        const result = await platformFinanceBackup.restoreFinanceBackup(payload, { mode });

        await tenantStore.auditLog({
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'platform_finance_restore',
            details: { source: req.params.filename, mode, ...result },
            ip: req.ip,
        });

        res.redirect(`${back}?success=restored&count=${result.restored_invoices}`);
    } catch (err) {
        console.error('[finance] restore file:', err);
        res.redirect(`${back}?error=${encodeURIComponent(err.message)}`);
    }
});

// ── Riwayat Pembayaran ──
router.get('/payments', async (req, res) => {
    try {
        const { page, limit, offset } = parsePagination(req.query);
        const range = platformFinanceService.defaultDateRange(req.query);
        const status = String(req.query.status || 'success').toLowerCase();
        const [result, tenants] = await Promise.all([
            platformFinanceService.getGatewayPayments({
                ...req.query,
                ...range,
                status,
                tenantId: req.query.tenant_id || '',
                gateway: req.query.gateway || '',
                limit,
                offset,
            }),
            tenantStore.listOperationalTenantsLite(),
        ]);
        const totalPages = Math.max(Math.ceil(result.total / limit), 1);

        res.render('platform/finance/payments', financeLocals(req, {
            title: 'Riwayat Pembayaran Gateway',
            active: 'finance-payments',
            financeSection: 'payments',
            payments: result.rows,
            tenants,
            filters: {
                ...range,
                tenantId: req.query.tenant_id || '',
                gateway: req.query.gateway || '',
                status: result.statusTab || status || 'success',
            },
            pagination: { page, totalPages, total: result.total, limit },
            summary: {
                total: result.total,
                totalAmount: result.totalAmount,
                tenantCount: result.tenantCount,
                successCount: result.successCount,
                statusCounts: result.statusCounts || { success: 0, pending: 0, failed: 0, all: 0 },
            },
            flash: flashFromQuery(req.query),
        }));
    } catch (err) {
        console.error('[finance] payments:', err);
        res.status(500).send('Error loading payments');
    }
});

// ── Rekap Per Tenant ──
router.get('/tenant-summary', async (req, res) => {
    try {
        const range = platformFinanceService.defaultDateRange(req.query);
        const summary = await platformFinanceService.getTenantPaymentRecap(range);
        const totals = summary.reduce(
            (acc, row) => {
                acc.total_tagihan += Number(row.total_tagihan) || 0;
                acc.unpaid_amount += Number(row.unpaid_amount) || 0;
                acc.paid_amount += Number(row.paid_amount) || 0;
                acc.isolir_amount += Number(row.isolir_amount) || 0;
                acc.paid_cash += Number(row.paid_cash) || 0;
                acc.paid_transfer += Number(row.paid_transfer) || 0;
                acc.paid_pg += Number(row.paid_pg) || 0;
                return acc;
            },
            { total_tagihan: 0, unpaid_amount: 0, paid_amount: 0, isolir_amount: 0, paid_cash: 0, paid_transfer: 0, paid_pg: 0 }
        );

        res.render('platform/finance/tenant-summary', financeLocals(req, {
            title: 'Rekap Pembayaran Per Tenant',
            active: 'finance-tenant-summary',
            financeSection: 'tenant-summary',
            summary,
            totals,
            filters: range,
            flash: flashFromQuery(req.query),
        }));
    } catch (err) {
        console.error('[finance] tenant-summary:', err);
        res.status(500).send('Error loading tenant summary');
    }
});

// ── Invoice Tenant ──
function invoiceListUrl(periodStart, extra = {}) {
    const qs = new URLSearchParams(extra);
    const match = /^(\d{4})-(\d{2})/.exec(String(periodStart || ''));
    if (match) {
        qs.set('month', String(Number(match[2])));
        qs.set('year', match[1]);
    }
    const query = qs.toString();
    return `/management/finance/invoices${query ? `?${query}` : ''}`;
}

router.get('/invoices', async (req, res) => {
    try {
        const range = platformFinanceService.defaultDateRange(req.query);
        const rows = await platformFinanceService.listTenantInvoiceOverview(range);
        const tenants = await tenantStore.listOperationalTenants();
        const totals = rows.reduce(
            (acc, row) => {
                acc.pokok_amount += Number(row.pokok_amount) || 0;
                acc.tax_amount += Number(row.tax_amount) || 0;
                acc.management_fee_amount += Number(row.management_fee_amount) || 0;
                acc.total_amount += Number(row.total_amount) || 0;
                if (row.has_invoice) {
                    acc.invoiced += 1;
                    if (row.status === 'paid') acc.paid_amount += Number(row.total_amount) || 0;
                    else acc.unpaid_amount += Number(row.total_amount) || 0;
                } else {
                    acc.pending += 1;
                }
                return acc;
            },
            {
                pokok_amount: 0,
                tax_amount: 0,
                management_fee_amount: 0,
                total_amount: 0,
                paid_amount: 0,
                unpaid_amount: 0,
                invoiced: 0,
                pending: 0,
            }
        );

        // Default kosong: hanya tampilkan form invoice jika tenant dipilih eksplisit via ?view=
        const viewTenantId = String(req.query.view || '').trim();
        const statementRow = viewTenantId
            ? (rows.find((r) => String(r.tenant_id) === viewTenantId) || null)
            : null;
        const statementInvoice = statementRow && statementRow.has_invoice
            ? await platformFinanceService.getTenantInvoice(statementRow.invoice_id)
            : null;

        res.render('platform/finance/invoices', financeLocals(req, {
            title: 'Invoice Tenant',
            active: 'finance-invoices',
            financeSection: 'invoices',
            rows,
            totals,
            tenants,
            statementRow,
            statementInvoice,
            itemTypes: platformFinanceService.MANUAL_INVOICE_ITEM_TYPES,
            selectedTenantId: req.query.tenant_id || '',
            filters: range,
            flash: flashFromQuery(req.query),
        }));
    } catch (err) {
        console.error('[finance] invoices:', err);
        res.status(500).send('Error loading invoices');
    }
});

router.post('/invoices/create', async (req, res) => {
    try {
        const invoice = await platformFinanceService.createManualTenantInvoice(
            req.body,
            req.session.platformAdminId
        );
        await tenantStore.auditLog({
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'platform_finance_invoice_created',
            tenantId: Number(invoice.tenant_id),
            details: { invoice_id: invoice.id, invoice_number: invoice.invoice_number, source: 'manual' },
            ip: req.ip,
        });
        res.redirect(invoiceListUrl(invoice.period_start, { success: 'created', view: invoice.tenant_id }));
    } catch (err) {
        res.redirect(invoiceListUrl(req.body.period_start, {
            error: err.message,
            view: req.body.tenant_id || '',
        }));
    }
});

router.post('/invoices/:id/update', async (req, res) => {
    let invoice = null;
    try {
        invoice = await platformFinanceService.getTenantInvoice(req.params.id);
        if (!invoice) throw new Error('Invoice tidak ditemukan.');
        await platformFinanceService.updateTenantInvoiceItems(req.params.id, req.body);
        await tenantStore.auditLog({
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'platform_finance_invoice_updated',
            tenantId: Number(invoice.tenant_id),
            details: { invoice_id: invoice.id, invoice_number: invoice.invoice_number },
            ip: req.ip,
        });
        res.redirect(invoiceListUrl(invoice.period_start, { success: 'saved', view: invoice.tenant_id }));
    } catch (err) {
        res.redirect(invoiceListUrl(invoice?.period_start, { error: err.message, view: invoice?.tenant_id || '' }));
    }
});

router.post('/invoices/generate', async (req, res) => {
    try {
        const { tenant_id, period_start, period_end } = req.body;
        if (!tenant_id || !period_start || !period_end) {
            throw new Error('Tenant dan periode wajib diisi.');
        }
        const invoice = await platformFinanceService.generateTenantInvoice(
            Number(tenant_id),
            period_start,
            period_end,
            req.session.platformAdminId
        );
        await tenantStore.auditLog({
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'platform_finance_invoice_created',
            tenantId: Number(tenant_id),
            details: { invoice_id: invoice.id, invoice_number: invoice.invoice_number },
            ip: req.ip,
        });
        res.redirect(`/management/finance/invoices/${invoice.id}?success=created`);
    } catch (err) {
        res.redirect(`/management/finance/invoices?error=${encodeURIComponent(err.message)}`);
    }
});

router.get('/invoices/:id', async (req, res) => {
    try {
        const invoice = await platformFinanceService.getTenantInvoice(req.params.id);
        if (!invoice) return res.status(404).send('Invoice tidak ditemukan.');
        res.render('platform/finance/invoice-detail', financeLocals(req, {
            title: `Invoice ${invoice.invoice_number}`,
            active: 'finance-invoices',
            financeSection: 'invoices',
            invoice,
            backUrl: invoiceListUrl(invoice.period_start, { view: invoice.tenant_id }),
            flash: flashFromQuery(req.query),
        }));
    } catch (err) {
        console.error('[finance] invoice detail:', err);
        res.status(500).send('Error loading invoice');
    }
});

router.get('/invoices/:id/print', async (req, res) => {
    try {
        const invoice = await platformFinanceService.getTenantInvoice(req.params.id);
        if (!invoice) return res.status(404).send('Invoice tidak ditemukan.');
        const company = res.locals.platformCompany || {};
        res.render('platform/finance/invoice-print', {
            layout: false,
            title: `Invoice ${invoice.invoice_number}`,
            invoice,
            company,
            formatRupiah,
        });
    } catch (err) {
        console.error('[finance] invoice print:', err);
        res.status(500).send('Error loading invoice print');
    }
});

router.post('/invoices/:id/status', async (req, res) => {
    const toList = req.body.return_to === 'list';
    try {
        const invoice = await platformFinanceService.updateTenantInvoiceStatus(req.params.id, req.body.status);
        if (toList && invoice) {
            return res.redirect(invoiceListUrl(invoice.period_start, { success: 'updated', view: invoice.tenant_id }));
        }
        res.redirect(`/management/finance/invoices/${req.params.id}?success=updated`);
    } catch (err) {
        if (toList) {
            const invoice = await platformFinanceService.getTenantInvoice(req.params.id).catch(() => null);
            return res.redirect(invoiceListUrl(invoice?.period_start, {
                error: err.message,
                view: invoice?.tenant_id || '',
            }));
        }
        res.redirect(`/management/finance/invoices/${req.params.id}?error=${encodeURIComponent(err.message)}`);
    }
});

function normalizeWhatsAppPhone(raw) {
    let digits = String(raw || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('0')) digits = `62${digits.slice(1)}`;
    if (!digits.startsWith('62')) digits = `62${digits}`;
    return digits;
}

router.post('/invoices/:id/send-whatsapp', async (req, res) => {
    const toList = req.body.return_to === 'list';
    const fs = require('fs');
    const path = require('path');
    let tempPdfPath = null;
    try {
        let invoice = await platformFinanceService.getTenantInvoice(req.params.id);
        if (!invoice) throw new Error('Invoice tidak ditemukan.');
        if (invoice.status === 'paid') throw new Error('Invoice sudah lunas.');

        const owner = invoice.ownerSnapshot || {};
        const phone = normalizeWhatsAppPhone(invoice.owner_phone || owner.owner_phone || '');
        if (!phone) throw new Error('Nomor HP owner tenant belum diisi.');

        const whatsappNotifications = require('../config/whatsapp-notifications');
        const resolved = await whatsappNotifications.resolveSendProvider(null);
        const provider = resolved && resolved.provider;
        if (!provider) {
            throw new Error(resolved?.error || 'WhatsApp gateway belum terhubung. Periksa Pengaturan WhatsApp.');
        }

        const { generateTenantInvoicePdf } = require('../config/platform/tenantInvoicePdf');
        const company = res.locals.platformCompany
            || await require('../config/platform/platformSettingsService').getCompanyProfile();
        const pdfResult = await generateTenantInvoicePdf(invoice.id, { invoice, company });

        const tempDir = path.join(__dirname, '../temp');
        if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
        tempPdfPath = path.join(tempDir, pdfResult.fileName);
        fs.writeFileSync(tempPdfPath, pdfResult.buffer);

        const monthFull = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
        const ps = String(invoice.period_start || '').slice(0, 7).split('-').map(Number);
        const periodLabel = ps[0] && ps[1] ? `${monthFull[ps[1] - 1]} ${ps[0]}` : (invoice.period_start || '-');
        const tenantName = invoice.tenant_name || owner.tenant_name || 'Tenant';
        const companyName = (company && company.company_name) || 'PT Kalimasada Inti Sarana';
        const total = formatRupiah(invoice.total_amount);
        const message = [
            `Halo ${tenantName},`,
            '',
            `Berikut invoice *${invoice.invoice_number}* dari ${companyName}.`,
            `Periode: ${periodLabel}`,
            `Total: ${total}`,
            '',
            'File PDF invoice terlampir.',
            '',
            'Terima kasih.',
        ].join('\n');

        const formattedNumber = whatsappNotifications.formatPhoneNumber(phone);
        const sendResult = await provider.sendMedia(formattedNumber, tempPdfPath, message, {
            mimetype: 'application/pdf',
            fileName: pdfResult.fileName,
        });
        if (!sendResult || !sendResult.success) {
            throw new Error(sendResult?.error || 'Gagal mengirim PDF lewat WhatsApp.');
        }

        if (invoice.status === 'draft') {
            invoice = await platformFinanceService.updateTenantInvoiceStatus(invoice.id, 'sent');
        }
        await tenantStore.auditLog({
            actorType: 'platform_admin',
            actorId: req.session?.platformAdminId || null,
            action: 'platform_finance_invoice_sent_whatsapp',
            tenantId: Number(invoice.tenant_id),
            details: {
                invoice_id: invoice.id,
                invoice_number: invoice.invoice_number,
                phone,
                with_pdf: true,
                file_name: pdfResult.fileName,
            },
        }).catch(() => {});

        if (toList) {
            return res.redirect(invoiceListUrl(invoice.period_start, {
                success: 'sent_wa',
                view: invoice.tenant_id,
            }));
        }
        return res.redirect(`/management/finance/invoices/${invoice.id}?success=sent_wa`);
    } catch (err) {
        if (toList) {
            const invoice = await platformFinanceService.getTenantInvoice(req.params.id).catch(() => null);
            return res.redirect(invoiceListUrl(invoice?.period_start, {
                error: err.message,
                view: invoice?.tenant_id || '',
            }));
        }
        res.redirect(`/management/finance/invoices/${req.params.id}?error=${encodeURIComponent(err.message)}`);
    } finally {
        if (tempPdfPath) {
            try {
                if (fs.existsSync(tempPdfPath)) fs.unlinkSync(tempPdfPath);
            } catch (_) { /* ignore cleanup errors */ }
        }
    }
});

router.post('/invoices/:id/delete', async (req, res) => {
    try {
        const invoice = await platformFinanceService.getTenantInvoice(req.params.id);
        await platformFinanceService.deleteTenantInvoice(req.params.id);
        res.redirect(invoiceListUrl(invoice?.period_start, { success: 'deleted', view: invoice?.tenant_id || '' }));
    } catch (err) {
        const invoice = await platformFinanceService.getTenantInvoice(req.params.id).catch(() => null);
        res.redirect(invoiceListUrl(invoice?.period_start, {
            error: err.message,
            view: invoice?.tenant_id || '',
        }));
    }
});

// ── Pajak & Fee ──
router.get('/tax-fees', async (req, res) => {
    try {
        const settings = await platformFinanceService.getFinanceSettings();
        const { year } = platformFinanceService.defaultDateRange({ year: req.query.year });
        const breakdown = await platformFinanceService.getTaxFeeBreakdownByMonth({ year });

        res.render('platform/finance/tax-fees', financeLocals(req, {
            title: 'Pajak & Fee Management',
            active: 'finance-tax-fees',
            financeSection: 'tax-fees',
            settings,
            breakdown,
            year,
            flash: flashFromQuery(req.query),
        }));
    } catch (err) {
        console.error('[finance] tax-fees:', err);
        res.status(500).send('Error loading tax fees');
    }
});

router.post('/tax-fees', async (req, res) => {
    try {
        await platformFinanceService.saveFinanceSettings(req.body);
        await tenantStore.auditLog({
            actorType: 'SuperAdmin',
            actorId: req.session.platformAdminId,
            action: 'platform_finance_settings_updated',
            details: req.body,
            ip: req.ip,
        });
        res.redirect('/management/finance/tax-fees?success=saved');
    } catch (err) {
        res.redirect(`/management/finance/tax-fees?error=${encodeURIComponent(err.message)}`);
    }
});

// ── Catatan Pemasukan ──
router.get('/income', async (req, res) => {
    try {
        const range = platformFinanceService.defaultDateRange(req.query);
        const incomes = await platformFinanceService.listIncome(range);
        const categories = await platformFinanceService.listCategories('income');

        res.render('platform/finance/income', financeLocals(req, {
            title: 'Catatan Pemasukan',
            active: 'finance-income',
            financeSection: 'income',
            incomes,
            categories,
            filters: range,
            flash: flashFromQuery(req.query),
        }));
    } catch (err) {
        console.error('[finance] income:', err);
        res.status(500).send('Error loading income');
    }
});

function ledgerUrl(req, kind, flash, transactionDate) {
    const qs = new URLSearchParams();
    const match = /^(\d{4})-(\d{2})/.exec(String(transactionDate || ''));
    if (match) {
        qs.set('month', String(Number(match[2])));
        qs.set('year', match[1]);
    } else {
        try {
            const ref = new URL(req.get('referer') || '', 'http://localhost');
            ['month', 'year'].forEach((key) => {
                const value = ref.searchParams.get(key);
                if (value) qs.set(key, value);
            });
        } catch (_) { /* referer tidak valid */ }
    }
    Object.entries(flash).forEach(([key, value]) => qs.set(key, value));
    return `/management/finance/${kind}?${qs.toString()}`;
}

router.post('/income', async (req, res) => {
    try {
        const row = await platformFinanceService.createIncome(req.body);
        res.redirect(ledgerUrl(req, 'income', { success: 'created' }, row?.transaction_date));
    } catch (err) {
        res.redirect(ledgerUrl(req, 'income', { error: err.message }));
    }
});

router.post('/income/:id', async (req, res) => {
    try {
        const row = await platformFinanceService.updateIncome(req.params.id, req.body);
        res.redirect(ledgerUrl(req, 'income', { success: 'updated' }, row?.transaction_date));
    } catch (err) {
        res.redirect(ledgerUrl(req, 'income', { error: err.message }));
    }
});

router.post('/income/:id/delete', async (req, res) => {
    try {
        await platformFinanceService.deleteIncome(req.params.id);
        res.redirect(ledgerUrl(req, 'income', { success: 'deleted' }));
    } catch (err) {
        res.redirect(ledgerUrl(req, 'income', { error: err.message }));
    }
});

// ── Catatan Pengeluaran ──
router.get('/expenses', async (req, res) => {
    try {
        const range = platformFinanceService.defaultDateRange(req.query);
        const expenses = await platformFinanceService.listExpenses(range);
        const categories = await platformFinanceService.listCategories('expense');

        res.render('platform/finance/expenses', financeLocals(req, {
            title: 'Catatan Pengeluaran',
            active: 'finance-expenses',
            financeSection: 'expenses',
            expenses,
            categories,
            filters: range,
            flash: flashFromQuery(req.query),
        }));
    } catch (err) {
        console.error('[finance] expenses:', err);
        res.status(500).send('Error loading expenses');
    }
});

router.post('/expenses', async (req, res) => {
    try {
        const row = await platformFinanceService.createExpense(req.body);
        res.redirect(ledgerUrl(req, 'expenses', { success: 'created' }, row?.transaction_date));
    } catch (err) {
        res.redirect(ledgerUrl(req, 'expenses', { error: err.message }));
    }
});

router.post('/expenses/:id', async (req, res) => {
    try {
        const row = await platformFinanceService.updateExpense(req.params.id, req.body);
        res.redirect(ledgerUrl(req, 'expenses', { success: 'updated' }, row?.transaction_date));
    } catch (err) {
        res.redirect(ledgerUrl(req, 'expenses', { error: err.message }));
    }
});

router.post('/expenses/:id/delete', async (req, res) => {
    try {
        await platformFinanceService.deleteExpense(req.params.id);
        res.redirect(ledgerUrl(req, 'expenses', { success: 'deleted' }));
    } catch (err) {
        res.redirect(ledgerUrl(req, 'expenses', { error: err.message }));
    }
});

function categoryReturnKind(bodyType, returnTo) {
    const fromBody = String(bodyType || '').trim().toLowerCase();
    if (fromBody === 'income') return 'income';
    if (fromBody === 'expense') return 'expenses';
    const path = String(returnTo || '');
    if (path.includes('/expenses')) return 'expenses';
    return 'income';
}

router.post('/categories', async (req, res) => {
    const kind = categoryReturnKind(req.body.type, req.body.return_to);
    try {
        await platformFinanceService.createCategory(req.body);
        res.redirect(ledgerUrl(req, kind, { success: 'category_created' }));
    } catch (err) {
        res.redirect(ledgerUrl(req, kind, { error: err.message }));
    }
});

router.post('/categories/:id', async (req, res) => {
    const kind = categoryReturnKind(req.body.type, req.body.return_to);
    try {
        await platformFinanceService.updateCategory(req.params.id, req.body);
        res.redirect(ledgerUrl(req, kind, { success: 'category_updated' }));
    } catch (err) {
        res.redirect(ledgerUrl(req, kind, { error: err.message }));
    }
});

router.post('/categories/:id/delete', async (req, res) => {
    const kind = categoryReturnKind(req.body.type, req.body.return_to);
    try {
        await platformFinanceService.deleteCategory(req.params.id);
        res.redirect(ledgerUrl(req, kind, { success: 'category_deleted' }));
    } catch (err) {
        res.redirect(ledgerUrl(req, kind, { error: err.message }));
    }
});

// ── Laporan Keuangan ──
router.get('/reports', async (req, res) => {
    try {
        const range = platformFinanceService.defaultDateRange(req.query);
        const report = await platformFinanceService.getPlatformFinancialReport(range);

        res.render('platform/finance/reports', financeLocals(req, {
            title: 'Laporan Keuangan Platform',
            active: 'finance-reports',
            financeSection: 'reports',
            report,
            filters: range,
            flash: flashFromQuery(req.query),
        }));
    } catch (err) {
        console.error('[finance] reports:', err);
        res.status(500).send('Error loading reports');
    }
});

router.get('/reports/export.xlsx', async (req, res) => {
    try {
        const range = platformFinanceService.defaultDateRange(req.query);
        const report = await platformFinanceService.getPlatformFinancialReport(range);

        const workbook = new ExcelJS.Workbook();
        const summarySheet = workbook.addWorksheet('Ringkasan');
        summarySheet.columns = [
            { header: 'Item', key: 'item', width: 30 },
            { header: 'Nilai', key: 'value', width: 20 },
        ];
        summarySheet.addRow({ item: 'Total Koleksi Gateway', value: report.summary.totalGross });
        summarySheet.addRow({ item: 'Total PPN', value: report.summary.totalTax });
        summarySheet.addRow({ item: 'Total BHP USO', value: report.summary.totalBhpUso });
        summarySheet.addRow({ item: 'Total Management Fee', value: report.summary.totalManagementFee });
        summarySheet.addRow({ item: 'Pemasukan Manual', value: report.summary.totalIncomeManual });
        summarySheet.addRow({ item: 'Total Pengeluaran', value: report.summary.totalExpense });
        summarySheet.addRow({ item: 'Laba Bersih Platform', value: report.summary.netProfit });
        summarySheet.addRow({ item: 'Periode', value: `${range.startDate} - ${range.endDate}` });

        const tenantSheet = workbook.addWorksheet('Per Tenant');
        tenantSheet.columns = [
            { header: 'Tenant', key: 'tenant', width: 25 },
            { header: 'Owner', key: 'owner', width: 20 },
            { header: 'Transaksi', key: 'tx', width: 12 },
            { header: 'Gross', key: 'gross', width: 15 },
            { header: 'PPN', key: 'tax', width: 15 },
            { header: 'BHP USO', key: 'bhp', width: 15 },
            { header: 'Mgmt Fee', key: 'fee', width: 15 },
            { header: 'Net', key: 'net', width: 15 },
        ];
        for (const row of report.tenantSummary) {
            tenantSheet.addRow({
                tenant: row.tenant_name,
                owner: row.owner_name,
                tx: row.transaction_count,
                gross: row.gross_amount,
                tax: row.tax_amount,
                bhp: row.bhp_uso_amount,
                fee: row.management_fee_amount,
                net: row.net_amount,
            });
        }

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=laporan-finance-platform-${range.startDate}-${range.endDate}.xlsx`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('[finance] export:', err);
        res.status(500).json({ success: false, message: err.message });
    }
});

module.exports = router;
