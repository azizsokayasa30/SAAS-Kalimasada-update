'use strict';

const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const puppeteer = require('puppeteer');
const platformFinanceService = require('./platformFinanceService');
const platformSettingsService = require('./platformSettingsService');
const { formatRupiah } = require('./formatRupiah');

const PUPPETEER_ARGS = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-software-rasterizer',
];

const TEMPLATE_PATH = path.join(__dirname, '../../views/platform/finance/invoice-print.ejs');
const PUBLIC_DIR = path.join(__dirname, '../../public');

function safeFileName(value) {
    return String(value || 'invoice')
        .replace(/[^\w.-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 80) || 'invoice';
}

function toPublicFilePath(urlPath) {
    const raw = String(urlPath || '').trim();
    if (!raw) return null;
    if (raw.startsWith('data:')) return null;
    const cleaned = raw.replace(/^https?:\/\/[^/]+/i, '');
    const rel = cleaned.replace(/^\/+/, '');
    if (!rel || rel.includes('..')) return null;
    const abs = path.join(PUBLIC_DIR, rel);
    if (!abs.startsWith(PUBLIC_DIR)) return null;
    return fs.existsSync(abs) ? abs : null;
}

function fileToDataUri(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return '';
    const ext = path.extname(filePath).slice(1).toLowerCase();
    const mime = ext === 'jpg' || ext === 'jpeg'
        ? 'image/jpeg'
        : ext === 'webp'
            ? 'image/webp'
            : ext === 'gif'
                ? 'image/gif'
                : 'image/png';
    return `data:${mime};base64,${fs.readFileSync(filePath).toString('base64')}`;
}

function resolveCompanyForPdf(company = {}) {
    const logoPath = company.logo_path || '/img/logo.png';
    const file = toPublicFilePath(logoPath) || toPublicFilePath('/img/logo.png');
    const dataUri = fileToDataUri(file);
    return {
        ...company,
        logo_path: dataUri || logoPath,
    };
}

function absolutizeLocalAssets(html) {
    return String(html || '').replace(
        /(src|href)=["'](\/[^"']+)["']/gi,
        (match, attr, urlPath) => {
            const file = toPublicFilePath(urlPath);
            if (!file) return match;
            const dataUri = fileToDataUri(file);
            if (!dataUri) return match;
            return `${attr}="${dataUri}"`;
        }
    );
}

async function renderPdf(html) {
    const browser = await puppeteer.launch({
        headless: true,
        args: PUPPETEER_ARGS,
    });
    try {
        const page = await browser.newPage();
        await page.setContent(html, { waitUntil: 'domcontentloaded' });
        const pdfBuffer = await page.pdf({
            format: 'A4',
            printBackground: true,
            margin: { top: '0.5cm', bottom: '0.5cm', left: '0.5cm', right: '0.5cm' },
        });
        return Buffer.isBuffer(pdfBuffer) ? pdfBuffer : Buffer.from(pdfBuffer);
    } finally {
        await browser.close();
    }
}

async function generateTenantInvoicePdf(invoiceId, options = {}) {
    const invoice = options.invoice || await platformFinanceService.getTenantInvoice(invoiceId);
    if (!invoice) throw new Error(`Invoice tenant tidak ditemukan: ${invoiceId}`);

    const companyRaw = options.company || await platformSettingsService.getCompanyProfile();
    const company = resolveCompanyForPdf(companyRaw);

    let html = await ejs.renderFile(TEMPLATE_PATH, {
        title: `Invoice ${invoice.invoice_number || invoice.id}`,
        invoice,
        company,
        formatRupiah,
        forPdf: true,
    }, { async: true });

    html = absolutizeLocalAssets(html);
    const buffer = await renderPdf(html);
    const fileName = `Invoice-${safeFileName(invoice.invoice_number || invoice.id)}.pdf`;
    return { buffer, fileName, invoice };
}

module.exports = {
    generateTenantInvoicePdf,
};
