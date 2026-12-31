/**
 * Tool build APK Flutter (billing_kalimasada_mobile) dari panel admin.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { getSetting, setSetting } = require('../config/settingsManager');
const { getPublicAppBaseUrl, getMobileApiBaseUrl } = require('../config/public-endpoint');

const PROJECT_ROOT = path.join(__dirname, '..');
const MOBILE_DIR = path.join(PROJECT_ROOT, 'billing_kalimasada_mobile');
const ENV_PATH = path.join(MOBILE_DIR, '.env');
const PUBSPEC_PATH = path.join(MOBILE_DIR, 'pubspec.yaml');
const MANIFEST_XML_PATH = path.join(MOBILE_DIR, 'android/app/src/main/AndroidManifest.xml');
const PUBLIC_APK_DIR = path.join(PROJECT_ROOT, 'public/mobile-app');
const DEFAULT_FLUTTER_SDK_PATH = path.join(PUBLIC_APK_DIR, 'flutter-sdk/bin/flutter');
const DEFAULT_ANDROID_SDK_PATH = path.join(PUBLIC_APK_DIR, 'android-sdk');
const GRADLE_USER_HOME = path.join(PUBLIC_APK_DIR, '.gradle-home');
const PUB_CACHE_DIR = path.join(PUBLIC_APK_DIR, '.pub-cache');
const KEYSTORE_DIR = path.join(PUBLIC_APK_DIR, 'keystore');
const KEYSTORE_FILE = path.join(KEYSTORE_DIR, 'kalimasada.jks');
const KEY_PROPERTIES_PATH = path.join(MOBILE_DIR, 'android/key.properties');
/** SHA-256 sertifikat APK lapangan 6.2.7 (.prod). Update OTA wajib memakai sertifikat yang sama. */
const PRODUCTION_CERT_SHA256 = 'a170e0dd8e7c210618651ae88f6ba4c1b890c11677360acf1a83a6a718761e71';
const MIN_KNOWN_PRODUCTION_BUILD = 91;
const OTA_LATEST_APK_NAME = 'kalimasada-mobile-latest.apk';
const PUBLISHED_MANIFEST_NAME = 'published-manifest.json';
const OTA_HOLD_NAME = 'ota-hold.json';
const BUILD_STATUS_PATH = path.join(PROJECT_ROOT, 'data/mobile-android-build.json');
/** Package production di lapangan (OTA harus menimpa app 6.2.7 yang memakai .prod). */
const EXPECTED_PRODUCTION_PACKAGE = 'com.example.billing_kalimasada_mobile.prod';
const GRADLE_APP_PATH = path.join(MOBILE_DIR, 'android/app/build.gradle.kts');

function getExpectedCertSha256() {
    const fromSettings = normalizeSha256(getSetting('mobile_android_expected_cert_sha256', '') || '');
    return fromSettings || PRODUCTION_CERT_SHA256;
}

function setExpectedCertSha256(sha256) {
    const n = normalizeSha256(sha256);
    if (!n || n.length !== 64) {
        throw new Error('SHA-256 sertifikat tidak valid');
    }
    setSetting('mobile_android_expected_cert_sha256', n);
    return n;
}

/** APK universal (arm + arm64 + x86_64) — ~70 MB, kompatibel semua perangkat Android. */
const BUILD_APK_ARGS = [
    'build',
    'apk',
    '--release',
    '--flavor',
    'production',
    '--dart-define=APP_FLAVOR=production',
    '--no-pub'
];
const BUILT_RELEASE_APK_REL = 'build/app/outputs/flutter-apk/app-production-release.apk';
const REQUIRED_APK_LIBS = [
    'lib/armeabi-v7a/libapp.so',
    'lib/arm64-v8a/libapp.so',
    'lib/x86_64/libapp.so'
];
const MIN_APK_BYTES = 55 * 1024 * 1024;

function normalizeSha256(hex) {
    return String(hex || '')
        .replace(/[^a-fA-F0-9]/g, '')
        .toLowerCase();
}

function readKeystoreCertSha256(keystorePath, storePass) {
    const { execFileSync } = require('child_process');
    const out = execFileSync(
        'keytool',
        ['-list', '-v', '-keystore', keystorePath, '-storepass', storePass],
        { encoding: 'utf8', maxBuffer: 1024 * 1024 }
    );
    const m = out.match(/SHA256:\s*([A-F0-9:]+)/i);
    return m ? normalizeSha256(m[1]) : '';
}

function readKeystoreConfig() {
    const storeFile = String(getSetting('mobile_android_keystore_path', '') || '').trim() || KEYSTORE_FILE;
    const storePassword = String(getSetting('mobile_android_keystore_password', '') || 'android');
    const keyAlias = String(getSetting('mobile_android_key_alias', '') || 'androiddebugkey');
    const keyPassword = String(getSetting('mobile_android_key_password', '') || storePassword);
    return { storeFile, storePassword, keyAlias, keyPassword };
}

function readKeystoreStatus() {
    const cfg = readKeystoreConfig();
    const expected = getExpectedCertSha256();
    const exists = fs.existsSync(cfg.storeFile);
    if (!exists) {
        return {
            ready: false,
            path: cfg.storeFile,
            matches_production: false,
            sha256: '',
            expected_sha256: expected,
            can_bootstrap: true,
            message:
                'Keystore belum ada. Buat keystore baru dari panel, atau salin file produksi ke public/mobile-app/keystore/kalimasada.jks'
        };
    }
    try {
        const sha256 = readKeystoreCertSha256(cfg.storeFile, cfg.storePassword);
        const matches = sha256 === expected;
        return {
            ready: true,
            path: cfg.storeFile,
            matches_production: matches,
            sha256,
            expected_sha256: expected,
            can_bootstrap: false,
            message: matches
                ? 'Keystore cocok — signing & update OTA aman.'
                : 'Keystore tidak cocok dengan sertifikat yang diharapkan. Ganti file keystore, atau adopsi SHA keystore ini sebagai baseline baru (perangkat lama harus install ulang).'
        };
    } catch (e) {
        return {
            ready: false,
            path: cfg.storeFile,
            matches_production: false,
            sha256: '',
            expected_sha256: expected,
            can_bootstrap: true,
            message: `Keystore tidak bisa dibaca: ${e.message}. Periksa password/alias di settings.`
        };
    }
}

/**
 * Buat keystore release baru (sekali) dan jadikan SHA-nya baseline OTA server ini.
 * Perangkat yang sudah terpasang APK lama (sertifikat berbeda) harus install ulang.
 */
function bootstrapKeystore(options = {}) {
    const cfg = readKeystoreConfig();
    const force = options.force === true;
    if (fs.existsSync(cfg.storeFile) && !force) {
        const st = readKeystoreStatus();
        if (st.ready && st.matches_production) return st;
        if (st.ready && st.sha256) {
            setExpectedCertSha256(st.sha256);
            return readKeystoreStatus();
        }
    }

    const { execFileSync } = require('child_process');
    if (!fs.existsSync(KEYSTORE_DIR)) fs.mkdirSync(KEYSTORE_DIR, { recursive: true });
    if (fs.existsSync(cfg.storeFile) && force) {
        fs.renameSync(cfg.storeFile, `${cfg.storeFile}.bak-${Date.now()}`);
    }

    execFileSync(
        'keytool',
        [
            '-genkeypair',
            '-v',
            '-keystore', cfg.storeFile,
            '-alias', cfg.keyAlias,
            '-keyalg', 'RSA',
            '-keysize', '2048',
            '-validity', '10000',
            '-storepass', cfg.storePassword,
            '-keypass', cfg.keyPassword,
            '-dname', 'CN=Kalimasada Mobile, OU=Mobile, O=Kalimasada Inti Sarana, L=Jakarta, ST=DKI, C=ID'
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const sha256 = readKeystoreCertSha256(cfg.storeFile, cfg.storePassword);
    setExpectedCertSha256(sha256);
    setSetting('mobile_android_keystore_path', cfg.storeFile);
    setSetting('mobile_android_keystore_password', cfg.storePassword);
    setSetting('mobile_android_key_alias', cfg.keyAlias);
    setSetting('mobile_android_key_password', cfg.keyPassword);

    return readKeystoreStatus();
}

function adoptCurrentKeystoreAsBaseline() {
    const st = readKeystoreStatus();
    if (!st.ready || !st.sha256) {
        throw new Error(st.message || 'Keystore belum siap untuk diadopsi');
    }
    setExpectedCertSha256(st.sha256);
    return readKeystoreStatus();
}

function writeAndroidKeyProperties() {
    const cfg = readKeystoreConfig();
    let st = readKeystoreStatus();
    if (!st.ready) {
        throw new Error(st.message);
    }
    if (!st.matches_production) {
        // Auto-adopsi sekali jika belum pernah set baseline di settings (server baru).
        const hasCustomBaseline = !!normalizeSha256(getSetting('mobile_android_expected_cert_sha256', '') || '');
        if (!hasCustomBaseline && st.sha256) {
            setExpectedCertSha256(st.sha256);
            st = readKeystoreStatus();
        }
    }
    if (!st.matches_production) {
        throw new Error(`${st.message} Path: ${cfg.storeFile}`);
    }
    const dir = path.dirname(KEY_PROPERTIES_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const lines = [
        `storePassword=${cfg.storePassword}`,
        `keyPassword=${cfg.keyPassword}`,
        `keyAlias=${cfg.keyAlias}`,
        `storeFile=${cfg.storeFile}`
    ];
    fs.writeFileSync(KEY_PROPERTIES_PATH, lines.join('\n') + '\n', 'utf8');
    return cfg;
}

function resolveMinimumBuildNumber() {
    let max = MIN_KNOWN_PRODUCTION_BUILD;
    const settingBuild = parseInt(String(getSetting('mobile_app_build', '') || ''), 10);
    if (Number.isFinite(settingBuild) && settingBuild > max) max = settingBuild;
    if (fs.existsSync(PUBSPEC_PATH)) {
        const ver = parsePubspecVersion(fs.readFileSync(PUBSPEC_PATH, 'utf8'));
        if (ver.versionCode > max) max = ver.versionCode;
    }
    const manifestPath = path.join(PUBLIC_APK_DIR, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
        try {
            const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            const bn = parseInt(String(m.build_number || ''), 10);
            if (Number.isFinite(bn) && bn > max) max = bn;
        } catch (_) {}
    }
    return max;
}

function normalizeBuildNumber(requested) {
    const req = parseInt(String(requested), 10);
    const min = resolveMinimumBuildNumber();
    if (!Number.isFinite(req) || req <= min) return min + 1;
    return req;
}

function resolveAaptPath() {
    const buildToolsRoot = path.join(DEFAULT_ANDROID_SDK_PATH, 'build-tools');
    if (!fs.existsSync(buildToolsRoot)) return null;
    const versions = fs
        .readdirSync(buildToolsRoot)
        .filter((name) => fs.existsSync(path.join(buildToolsRoot, name, 'aapt')))
        .sort()
        .reverse();
    return versions.length ? path.join(buildToolsRoot, versions[0], 'aapt') : null;
}

function resolveApksignerPath() {
    const buildToolsRoot = path.join(DEFAULT_ANDROID_SDK_PATH, 'build-tools');
    if (!fs.existsSync(buildToolsRoot)) return null;
    const versions = fs
        .readdirSync(buildToolsRoot)
        .sort()
        .reverse();
    for (const name of versions) {
        const unix = path.join(buildToolsRoot, name, 'apksigner');
        const win = path.join(buildToolsRoot, name, 'apksigner.bat');
        if (fs.existsSync(unix)) return unix;
        if (fs.existsSync(win)) return win;
    }
    return null;
}

/**
 * Pastikan flavor production memakai applicationIdSuffix .prod.
 * Package di lapangan saat ini: com.example.billing_kalimasada_mobile.prod.
 */
function assertProductionPackageConfig() {
    if (!fs.existsSync(GRADLE_APP_PATH)) {
        throw new Error(`File Gradle tidak ditemukan: ${GRADLE_APP_PATH}`);
    }
    const src = fs.readFileSync(GRADLE_APP_PATH, 'utf8');
    if (/create\s*\(\s*["']local["']\s*\)/.test(src) || /applicationIdSuffix\s*=\s*["']\.local["']/.test(src)) {
        throw new Error(
            'Flavor/package lokal (.local) tidak boleh dipakai. HP hanya boleh punya satu app Kalimasada Mobile.'
        );
    }
    const prodBlock = src.match(/create\s*\(\s*["']production["']\s*\)\s*\{([\s\S]*?)\n\s*\}/);
    if (!prodBlock) {
        throw new Error(
            'Flavor production tidak ditemukan di android/app/build.gradle.kts — periksa konfigurasi Android.'
        );
    }
    const block = prodBlock[1];
    const suffixMatch = block.match(/applicationIdSuffix\s*=\s*["']([^"']+)["']/);
    const suffix = suffixMatch ? suffixMatch[1] : '';
    if (suffix !== '.prod') {
        throw new Error(
            `Flavor production wajib applicationIdSuffix ".prod" (sekarang "${suffix || 'kosong'}"). ` +
                `OTA butuh package ${EXPECTED_PRODUCTION_PACKAGE} agar update menimpa app yang terpasang.`
        );
    }
    appendBuildLog(
        `Package production OK → ${EXPECTED_PRODUCTION_PACKAGE}`
    );
}

function readApkBadging(apkPath) {
    const { execFileSync } = require('child_process');
    const aapt = resolveAaptPath();
    if (!aapt) return { packageName: null, label: null };
    try {
        const out = execFileSync(aapt, ['dump', 'badging', apkPath], {
            encoding: 'utf8',
            maxBuffer: 2 * 1024 * 1024
        });
        const pkg = out.match(/package:\s*name='([^']+)'/);
        const label = out.match(/application-label:'([^']*)'/);
        return {
            packageName: pkg ? pkg[1] : null,
            label: label ? label[1] : null
        };
    } catch (_) {
        return { packageName: null, label: null };
    }
}

function readApkPackageName(apkPath) {
    return readApkBadging(apkPath).packageName;
}

function validateBuiltApk(apkPath) {
    if (!fs.existsSync(apkPath)) {
        throw new Error(`APK tidak ditemukan: ${apkPath}`);
    }
    const st = fs.statSync(apkPath);
    const sizeMb = Math.round(st.size / (1024 * 1024));
    if (st.size < MIN_APK_BYTES) {
        throw new Error(
            `APK tidak valid: ukuran ${sizeMb} MB (harus ~70 MB universal). Build mungkin hanya 1 arsitektur — coba build ulang.`
        );
    }
    const { execFileSync } = require('child_process');
    let listing = '';
    try {
        listing = execFileSync('unzip', ['-l', apkPath], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    } catch (e) {
        throw new Error(`APK tidak valid: tidak bisa dibaca (${e.message})`);
    }
    const missing = REQUIRED_APK_LIBS.filter((lib) => !listing.includes(lib));
    if (missing.length) {
        throw new Error(
            `APK tidak lengkap — arsitektur hilang: ${missing.join(', ')}. Gunakan build universal (semua ABI).`
        );
    }
    appendBuildLog(`Validasi APK OK: ${sizeMb} MB, semua arsitektur (arm, arm64, x86_64).`);

    const badging = readApkBadging(apkPath);
    const pkg = badging.packageName;
    if (!pkg) {
        throw new Error(
            'Package APK tidak bisa diverifikasi. aapt wajib ada agar update tidak gagal di HP pengguna.'
        );
    }
    if (pkg !== EXPECTED_PRODUCTION_PACKAGE) {
        throw new Error(
            `Package APK salah: "${pkg}" (harus "${EXPECTED_PRODUCTION_PACKAGE}"). ` +
                `Update OTA hanya menimpa app dengan package yang sama. Perbaiki flavor production lalu build ulang.`
        );
    }
    appendBuildLog(`Package APK cocok: ${pkg}`);
    if (badging.label && /\bprod\b/i.test(badging.label)) {
        throw new Error(
            `Nama APK salah: "${badging.label}". Update harus tetap Kalimasada Mobile, bukan Prod.`
        );
    }
    if (badging.label) {
        appendBuildLog(`Nama APK: ${badging.label}`);
    }

    const apksigner = resolveApksignerPath();
    if (!apksigner) {
        throw new Error(
            'apksigner tidak ditemukan. Sertifikat APK wajib dicek agar update tidak gagal di HP pengguna.'
        );
    }
    const certOut = execFileSync(apksigner, ['verify', '--print-certs', apkPath], {
        encoding: 'utf8'
    });
    const certMatch = certOut.match(/SHA-256 digest:\s*([a-f0-9]+)/i);
    if (!certMatch) {
        throw new Error('Sertifikat APK tidak terbaca. Build ulang sebelum dipublikasikan.');
    }
    const fp = certMatch[1].toLowerCase();
    if (fp !== getExpectedCertSha256()) {
        throw new Error(
            'Sertifikat APK tidak sama dengan aplikasi yang sudah terpasang. Update akan gagal. Periksa keystore.'
        );
    }
    appendBuildLog('Sertifikat APK cocok dengan aplikasi lapangan.');

    return { size_mb: sizeMb, package_name: pkg || null };
}

function getDefaultFlutterSdkPath() {
    return DEFAULT_FLUTTER_SDK_PATH;
}

function resolveFlutterPathSetting(storedPath) {
    const trimmed = String(storedPath || '').trim();
    return trimmed || getDefaultFlutterSdkPath();
}

let activeBuildChild = null;

function readBuildStatus() {
    try {
        if (!fs.existsSync(BUILD_STATUS_PATH)) {
            return { status: 'idle', logs: [] };
        }
        return JSON.parse(fs.readFileSync(BUILD_STATUS_PATH, 'utf8'));
    } catch (_) {
        return { status: 'idle', logs: [] };
    }
}

function writeBuildStatus(patch) {
    const prev = readBuildStatus();
    const next = { ...prev, ...patch, updated_at: new Date().toISOString() };
    if (!Array.isArray(next.logs)) next.logs = [];
    const dir = path.dirname(BUILD_STATUS_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(BUILD_STATUS_PATH, JSON.stringify(next, null, 2), 'utf8');
    return next;
}

function appendBuildLog(line) {
    const st = readBuildStatus();
    const logs = Array.isArray(st.logs) ? st.logs.slice() : [];
    logs.push({ at: new Date().toISOString(), line: String(line || '').trim() });
    if (logs.length > 400) logs.splice(0, logs.length - 400);
    writeBuildStatus({ logs });
}

function parsePubspecVersion(raw) {
    const m = String(raw || '').match(/version:\s*([0-9]+(?:\.[0-9]+)*)\+([0-9]+)/i);
    if (!m) return { versionName: '1.0.0', versionCode: 1 };
    return { versionName: m[1], versionCode: parseInt(m[2], 10) || 1 };
}

function readEnvApiUrl() {
    if (!fs.existsSync(ENV_PATH)) return '';
    const text = fs.readFileSync(ENV_PATH, 'utf8');
    for (const line of text.split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const m = t.match(/^(?:API_URL|BILLING_API_URL|API_BASE_URL)\s*=\s*(.+)$/i);
        if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    }
    return '';
}

function writeEnvApiUrl(apiUrl) {
    const url = String(apiUrl || '').trim().replace(/\/+$/, '');
    let lines = [];
    if (fs.existsSync(ENV_PATH)) {
        lines = fs.readFileSync(ENV_PATH, 'utf8').split('\n');
    } else if (fs.existsSync(path.join(MOBILE_DIR, '.env.example'))) {
        lines = fs.readFileSync(path.join(MOBILE_DIR, '.env.example'), 'utf8').split('\n');
    }

    const keys = ['API_URL', 'BILLING_API_URL', 'API_BASE_URL'];
    const found = new Set();
    const out = lines.map((line) => {
        const t = line.trim();
        for (const k of keys) {
            if (t.startsWith(`${k}=`) || t.match(new RegExp(`^${k}\\s*=`))) {
                found.add(k);
                return `${k}=${url}`;
            }
        }
        return line;
    });

    for (const k of keys) {
        if (!found.has(k)) out.push(`${k}=${url}`);
    }

    if (!fs.existsSync(MOBILE_DIR)) {
        throw new Error('Folder billing_kalimasada_mobile tidak ditemukan');
    }
    const body = out.join('\n').replace(/\n*$/, '\n');
    fs.writeFileSync(ENV_PATH, body, 'utf8');
    // Flavor production memuat .env.production lebih dulu — jaga sinkron dengan panel.
    const envProductionPath = path.join(MOBILE_DIR, '.env.production');
    fs.writeFileSync(
        envProductionPath,
        [
            '# Generated / synced dari panel Mobile App (flavor production)',
            `# ${new Date().toISOString()}`,
            '',
            `API_URL=${url}`,
            ''
        ].join('\n'),
        'utf8'
    );
    // pubspec.yaml memuat .env.local sebagai asset — file harus ada meski build production.
    const envLocalPath = path.join(MOBILE_DIR, '.env.local');
    if (!fs.existsSync(envLocalPath)) {
        fs.writeFileSync(
            envLocalPath,
            [
                '# Flavor local — dibuat otomatis agar asset bundle tidak gagal',
                `# ${new Date().toISOString()}`,
                '',
                'API_URL=http://127.0.0.1:4555',
                ''
            ].join('\n'),
            'utf8'
        );
    }
    return url;
}

const STRINGS_XML_PATH = path.join(
    MOBILE_DIR,
    'android/app/src/main/res/values/strings.xml'
);

function readAppName() {
    if (fs.existsSync(STRINGS_XML_PATH)) {
        const xml = fs.readFileSync(STRINGS_XML_PATH, 'utf8');
        const m = xml.match(/<string\s+name="app_name">([^<]*)<\/string>/);
        if (m) return normalizeProductionAppName(m[1]);
    }
    if (!fs.existsSync(MANIFEST_XML_PATH)) return 'Kalimasada Mobile';
    const xml = fs.readFileSync(MANIFEST_XML_PATH, 'utf8');
    const m = xml.match(/android:label="([^"]*)"/);
    if (m && !m[1].startsWith('@')) return normalizeProductionAppName(m[1]);
    return 'Kalimasada Mobile';
}

/** Nama launcher production harus tetap Kalimasada Mobile — jangan "Prod". */
function normalizeProductionAppName(name) {
    const raw = String(name || '').trim();
    if (!raw) return 'Kalimasada Mobile';
    const compact = raw.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (
        compact === 'kalimasadaprod' ||
        compact === 'kalimasadaproduction' ||
        /\bprod\b/i.test(raw)
    ) {
        return 'Kalimasada Mobile';
    }
    return raw;
}

function writeAppName(name) {
    const label = normalizeProductionAppName(name);
    const safe = label.replace(/[<>&"]/g, '');
    if (fs.existsSync(STRINGS_XML_PATH)) {
        let xml = fs.readFileSync(STRINGS_XML_PATH, 'utf8');
        if (/<string\s+name="app_name">/.test(xml)) {
            xml = xml.replace(
                /<string\s+name="app_name">[^<]*<\/string>/,
                `<string name="app_name">${safe}</string>`
            );
        } else {
            xml = xml.replace(
                /<\/resources>/,
                `    <string name="app_name">${safe}</string>\n</resources>`
            );
        }
        fs.writeFileSync(STRINGS_XML_PATH, xml, 'utf8');
        return safe;
    }
    if (!fs.existsSync(MANIFEST_XML_PATH)) {
        throw new Error('AndroidManifest.xml / strings.xml tidak ditemukan');
    }
    let xml = fs.readFileSync(MANIFEST_XML_PATH, 'utf8');
    if (!/android:label="/.test(xml)) {
        throw new Error('android:label tidak ditemukan di AndroidManifest.xml');
    }
    xml = xml.replace(/android:label="[^"]*"/, `android:label="${safe}"`);
    fs.writeFileSync(MANIFEST_XML_PATH, xml, 'utf8');
    return safe;
}

function writePubspecVersion(versionName, versionCode) {
    const vn = String(versionName || '').trim() || '1.0.0';
    const vc = Math.max(1, parseInt(String(versionCode), 10) || 1);
    if (!fs.existsSync(PUBSPEC_PATH)) {
        throw new Error('pubspec.yaml tidak ditemukan');
    }
    let text = fs.readFileSync(PUBSPEC_PATH, 'utf8');
    if (/^version:\s*.+$/m.test(text)) {
        text = text.replace(/^version:\s*.+$/m, `version: ${vn}+${vc}`);
    } else {
        text = `version: ${vn}+${vc}\n${text}`;
    }
    fs.writeFileSync(PUBSPEC_PATH, text, 'utf8');
    return { versionName: vn, versionCode: vc };
}

function detectJavaHome() {
    const candidates = [
        String(process.env.JAVA_HOME || '').trim(),
        '/usr/lib/jvm/java-17-openjdk-amd64',
        '/usr/lib/jvm/java-17-openjdk',
        '/usr/lib/jvm/java-21-openjdk-amd64'
    ].filter(Boolean);
    for (const home of candidates) {
        const javaBin = path.join(home, 'bin/java');
        if (fs.existsSync(javaBin)) {
            return { ready: true, path: home, java: javaBin };
        }
    }
    try {
        const { execFileSync } = require('child_process');
        const which = execFileSync('which', ['java'], { encoding: 'utf8' }).trim();
        if (which) return { ready: true, path: process.env.JAVA_HOME || '', java: which };
    } catch (_) {}
    return { ready: false, path: '', java: '' };
}

function detectAndroidSdk() {
    const candidates = [
        String(process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '').trim(),
        DEFAULT_ANDROID_SDK_PATH
    ].filter(Boolean);
    for (const sdk of candidates) {
        const platformTools = path.join(sdk, 'platform-tools');
        const hasSdkManager =
            fs.existsSync(path.join(sdk, 'cmdline-tools/latest/bin/sdkmanager')) ||
            fs.existsSync(path.join(sdk, 'cmdline-tools/bin/sdkmanager'));
        const hasPlatforms = fs.existsSync(path.join(sdk, 'platforms'));
        if (fs.existsSync(sdk) && (hasSdkManager || hasPlatforms || fs.existsSync(platformTools))) {
            return {
                ready: hasPlatforms || hasSdkManager,
                path: sdk,
                has_sdkmanager: hasSdkManager,
                has_platforms: hasPlatforms
            };
        }
    }
    return { ready: false, path: DEFAULT_ANDROID_SDK_PATH, has_sdkmanager: false, has_platforms: false };
}

function readBuildReadiness() {
    const flutter = detectFlutterBinary(resolveFlutterPathSetting(getSetting('mobile_android_flutter_path', '')));
    const java = detectJavaHome();
    const android = detectAndroidSdk();
    const keystore = readKeystoreStatus();
    const envOk = fs.existsSync(ENV_PATH) && !!readEnvApiUrl();
    const projectOk = fs.existsSync(MOBILE_DIR) && fs.existsSync(PUBSPEC_PATH);
    const items = [
        {
            id: 'project',
            label: 'Sumber Flutter (billing_kalimasada_mobile)',
            ready: projectOk,
            detail: projectOk ? MOBILE_DIR : 'Folder project tidak ditemukan'
        },
        {
            id: 'flutter',
            label: 'Flutter SDK',
            ready: !!flutter.exists,
            detail: flutter.exists ? flutter.path : 'Belum terpasang — lihat public/mobile-app/FLUTTER-SDK-INSTALL.md'
        },
        {
            id: 'java',
            label: 'Java JDK 17',
            ready: !!java.ready,
            detail: java.ready ? (java.path || java.java) : 'Belum terpasang — jalankan setup-android-build.sh'
        },
        {
            id: 'android_sdk',
            label: 'Android SDK',
            ready: !!android.ready,
            detail: android.ready ? android.path : 'Belum terpasang — jalankan public/mobile-app/setup-android-build.sh'
        },
        {
            id: 'keystore',
            label: 'Keystore signing',
            ready: !!(keystore.ready && keystore.matches_production),
            detail: keystore.message
        },
        {
            id: 'env',
            label: 'File .env (API_URL)',
            ready: envOk,
            detail: envOk ? readEnvApiUrl() : 'Belum ada — simpan konfigurasi API_URL dari panel'
        }
    ];
    const ready = items.every((i) => i.ready);
    return {
        ready,
        can_build: ready,
        items,
        flutter,
        java,
        android_sdk: android,
        keystore
    };
}

function readMobileBuildConfig() {
    const pubspec = fs.existsSync(PUBSPEC_PATH) ? fs.readFileSync(PUBSPEC_PATH, 'utf8') : '';
    const ver = parsePubspecVersion(pubspec);
    let manifestJson = null;
    const manifestPath = path.join(PUBLIC_APK_DIR, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
        try {
            manifestJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        } catch (_) {}
    }

    const suggestedApi =
        readEnvApiUrl() ||
        String(getSetting('mobile_android_default_api_url', '') || '').trim() ||
        getMobileApiBaseUrl() ||
        getPublicAppBaseUrl() ||
        '';

    const mobileApiBase = getMobileApiBaseUrl() || getPublicAppBaseUrl();
    const readiness = readBuildReadiness();

    return {
        api_url: suggestedApi,
        app_name: readAppName(),
        version_name: ver.versionName,
        version_code: ver.versionCode,
        release_notes:
            (manifestJson && manifestJson.release_notes) ||
            String(getSetting('mobile_app_release_notes', '') || ''),
        force_update: !!(manifestJson && manifestJson.force_update),
        apk_url: (manifestJson && manifestJson.apk_url) || String(getSetting('mobile_app_apk_url', '') || ''),
        flutter_path: resolveFlutterPathSetting(getSetting('mobile_android_flutter_path', '')),
        flutter_path_default: getDefaultFlutterSdkPath(),
        apk_publish_dir: PUBLIC_APK_DIR,
        ota_manifest_url: `${mobileApiBase}/api/mobile-adapter/app-update/manifest`,
        mobile_api_base_url: mobileApiBase,
        project_dir: MOBILE_DIR,
        env_path: ENV_PATH,
        pubspec_path: PUBSPEC_PATH,
        manifest_publish_path: manifestPath,
        build_status: readBuildStatus().status || 'idle',
        flutter_detected: readiness.flutter,
        java_detected: readiness.java,
        android_sdk_detected: readiness.android_sdk,
        keystore: readiness.keystore,
        readiness,
        min_build_number: resolveMinimumBuildNumber() + 1,
        latest_apk_files: listPublishedApks()
    };
}

function listPublishedApks() {
    if (!fs.existsSync(PUBLIC_APK_DIR)) return [];
    return fs
        .readdirSync(PUBLIC_APK_DIR)
        .filter((f) => f.toLowerCase().endsWith('.apk'))
        .map((f) => {
            const full = path.join(PUBLIC_APK_DIR, f);
            const st = fs.statSync(full);
            return {
                name: f,
                size_mb: Math.round((st.size / (1024 * 1024)) * 100) / 100,
                mtime: st.mtime.toISOString()
            };
        })
        .sort((a, b) => (a.mtime < b.mtime ? 1 : -1))
        .slice(0, 12);
}

function flutterBinaryRunnable(binPath) {
    if (!binPath) return false;
    try {
        const { execFileSync } = require('child_process');
        execFileSync(binPath, ['--version'], { stdio: 'ignore', timeout: 8000 });
        return true;
    } catch (_) {
        return false;
    }
}

function detectFlutterBinary(customPath) {
    const candidates = [];
    const resolved = resolveFlutterPathSetting(customPath);
    if (resolved) candidates.push(resolved);
    if (customPath && customPath !== resolved) candidates.push(customPath);
    candidates.push(getDefaultFlutterSdkPath());
    candidates.push('flutter');
    const home = process.env.HOME || process.env.USERPROFILE || '';
    if (home) {
        candidates.push(path.join(home, 'flutter/bin/flutter'));
        candidates.push(path.join(home, 'development/flutter/bin/flutter'));
        candidates.push(path.join(home, 'snap/flutter/common/flutter/bin/flutter'));
    }
    candidates.push('/opt/flutter/bin/flutter');
    candidates.push('/usr/local/bin/flutter');

    const seen = new Set();
    for (const c of candidates) {
        if (!c || seen.has(c)) continue;
        seen.add(c);
        if (c !== 'flutter' && !fs.existsSync(c)) continue;
        if (flutterBinaryRunnable(c)) {
            return { path: c, exists: true, mode: c === 'flutter' ? 'path' : 'file' };
        }
    }
    return { path: customPath || 'flutter', exists: false, mode: 'missing' };
}

function resolveFlutterExec(flutterPathSetting) {
    const det = detectFlutterBinary(flutterPathSetting);
    if (!det.exists && det.mode === 'missing') {
        throw new Error(
            'Flutter SDK tidak ditemukan. Isi path Flutter di Tool Android (mis. /home/user/flutter/bin/flutter) atau pasang Flutter di server.'
        );
    }
    return det.path;
}

function publishedManifestPath() {
    return path.join(PUBLIC_APK_DIR, PUBLISHED_MANIFEST_NAME);
}

function otaHoldPath() {
    return path.join(PUBLIC_APK_DIR, OTA_HOLD_NAME);
}

function liveManifestPath() {
    return path.join(PUBLIC_APK_DIR, 'manifest.json');
}

function versionedApkPath(versionName) {
    return path.join(PUBLIC_APK_DIR, `kalimasada-mobile-${String(versionName || '').trim()}.apk`);
}

function readJsonFile(filePath) {
    try {
        if (!fs.existsSync(filePath)) return null;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (_) {
        return null;
    }
}

function writeJsonFile(filePath, value) {
    if (!fs.existsSync(PUBLIC_APK_DIR)) {
        fs.mkdirSync(PUBLIC_APK_DIR, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function apkFileLooksReady(apkPath) {
    try {
        if (!apkPath || !fs.existsSync(apkPath)) return false;
        const st = fs.statSync(apkPath);
        if (!st.isFile() || st.size < 1024 * 1024) return false;
        const fd = fs.openSync(apkPath, 'r');
        const buf = Buffer.alloc(4);
        fs.readSync(fd, buf, 0, 4, 0);
        fs.closeSync(fd);
        return buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
    } catch (_) {
        return false;
    }
}

function resolveManifestApkPath(apkUrl) {
    const raw = String(apkUrl || '').trim();
    if (!raw) return null;
    let pathname = raw;
    try {
        if (/^https?:\/\//i.test(raw)) pathname = new URL(raw).pathname;
    } catch (_) {
        return null;
    }
    const base = path.basename(String(pathname).split('?')[0]);
    if (!base || !base.toLowerCase().endsWith('.apk')) return null;
    return path.join(PUBLIC_APK_DIR, base);
}

function normalizePublishManifest(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    const version = parsed.version != null ? String(parsed.version).trim() : '';
    const bnRaw = parsed.build_number != null ? parseInt(String(parsed.build_number), 10) : NaN;
    const build_number = Number.isFinite(bnRaw) && bnRaw >= 0 ? bnRaw : null;
    const apk_url = parsed.apk_url != null ? String(parsed.apk_url).trim() : '';
    const release_notes = parsed.release_notes != null ? String(parsed.release_notes).trim() : '';
    const forceRaw = parsed.force_update;
    const force_update =
        forceRaw === true ||
        forceRaw === 1 ||
        forceRaw === '1' ||
        String(forceRaw).toLowerCase() === 'true';
    if (!version || !apk_url || build_number == null) return null;
    return {
        version,
        build_number,
        apk_url,
        release_notes: release_notes || 'Pembaruan aplikasi mobile.',
        force_update
    };
}

function manifestApkIsReady(manifest) {
    const normalized = normalizePublishManifest(manifest);
    if (!normalized) return false;
    const versioned = versionedApkPath(normalized.version);
    if (!apkFileLooksReady(versioned)) return false;
    const referenced = resolveManifestApkPath(normalized.apk_url);
    if (!referenced || !apkFileLooksReady(referenced)) return false;
    const base = path.basename(referenced);
    if (base === OTA_LATEST_APK_NAME) return true;
    return base.includes(normalized.version);
}

function readLastSuccessfulManifest() {
    const published = normalizePublishManifest(readJsonFile(publishedManifestPath()));
    if (published && manifestApkIsReady(published)) return published;

    const live = normalizePublishManifest(readJsonFile(liveManifestPath()));
    if (live && manifestApkIsReady(live)) {
        writeJsonFile(publishedManifestPath(), live);
        return live;
    }
    return null;
}

function holdOtaUntilBuildFinishes() {
    const current = readLastSuccessfulManifest();
    writeJsonFile(otaHoldPath(), {
        held_at: new Date().toISOString(),
        manifest: current
    });
    return current;
}

function clearOtaHold() {
    try {
        if (fs.existsSync(otaHoldPath())) fs.unlinkSync(otaHoldPath());
    } catch (_) {}
}

function restoreLastSuccessfulManifest() {
    const held = readJsonFile(otaHoldPath());
    const heldManifest = held && normalizePublishManifest(held.manifest);
    const last = (heldManifest && manifestApkIsReady(heldManifest))
        ? heldManifest
        : readLastSuccessfulManifest();
    if (!last) return null;
    writeJsonFile(liveManifestPath(), last);
    writeJsonFile(publishedManifestPath(), last);
    setSetting('mobile_app_version', last.version);
    setSetting('mobile_app_build', String(last.build_number));
    setSetting('mobile_app_apk_url', last.apk_url);
    setSetting('mobile_app_release_notes', last.release_notes);
    return last;
}

/**
 * Manifest yang boleh dilihat aplikasi.
 * Saat build berjalan, tetap sajikan rilis sukses terakhir supaya notifikasi
 * versi baru tidak muncul sebelum APK siap. Rilis baru hanya keluar setelah
 * status build success dan file APK versinya ada.
 */
function readClientUpdateManifest() {
    const status = String(readBuildStatus().status || 'idle');
    const held = readJsonFile(otaHoldPath());

    if (status === 'running') {
        const heldManifest = held ? normalizePublishManifest(held.manifest) : null;
        if (heldManifest && manifestApkIsReady(heldManifest)) return heldManifest;
        const last = readLastSuccessfulManifest();
        return last;
    }

    if (status === 'failed' || status === 'cancelled') {
        const restored = restoreLastSuccessfulManifest();
        clearOtaHold();
        return restored;
    }

    const live = normalizePublishManifest(readJsonFile(liveManifestPath()));
    if (live && manifestApkIsReady(live)) {
        if (!readJsonFile(publishedManifestPath())) {
            writeJsonFile(publishedManifestPath(), live);
        }
        return live;
    }

    const last = readLastSuccessfulManifest();
    if (last) return last;

    const fromSettings = normalizePublishManifest({
        version: String(getSetting('mobile_app_version', '') || '').trim(),
        build_number: getSetting('mobile_app_build', ''),
        apk_url: String(getSetting('mobile_app_apk_url', '') || '').trim(),
        release_notes: String(getSetting('mobile_app_release_notes', '') || '').trim(),
        force_update: false
    });
    if (fromSettings && manifestApkIsReady(fromSettings)) return fromSettings;
    return null;
}

function writePublishManifest({ versionName, versionCode, apkFileName, releaseNotes, forceUpdate }) {
    if (!fs.existsSync(PUBLIC_APK_DIR)) {
        fs.mkdirSync(PUBLIC_APK_DIR, { recursive: true });
    }
    const apkName = apkFileName || `kalimasada-mobile-${versionName}.apk`;
    const versioned = versionedApkPath(versionName);
    const apkPath = path.join(PUBLIC_APK_DIR, apkName);
    if (!apkFileLooksReady(versioned) || !apkFileLooksReady(apkPath)) {
        throw new Error(
            `APK ${versionName} belum ada atau belum utuh. Manifest update tidak dipublikasikan.`
        );
    }
    const apk_url = `/mobile-app/${path.basename(apkPath)}`;
    const manifest = {
        version: versionName,
        build_number: versionCode,
        apk_url,
        force_update: !!forceUpdate,
        release_notes: String(releaseNotes || '').trim() || 'Pembaruan aplikasi mobile.'
    };
    writeJsonFile(liveManifestPath(), manifest);
    writeJsonFile(publishedManifestPath(), manifest);

    setSetting('mobile_app_version', versionName);
    setSetting('mobile_app_build', String(versionCode));
    setSetting('mobile_app_apk_url', apk_url);
    setSetting('mobile_app_release_notes', manifest.release_notes);

    return manifest;
}

function saveMobileBuildConfig(input) {
    const apiUrl = writeEnvApiUrl(input.api_url);
    const appName = writeAppName(input.app_name);
    const { versionName, versionCode } = writePubspecVersion(input.version_name, input.version_code);

    if (input.flutter_path != null) {
        setSetting('mobile_android_flutter_path', resolveFlutterPathSetting(input.flutter_path));
    }
    if (input.api_url) {
        setSetting('mobile_android_default_api_url', apiUrl);
    }

    if (input.release_notes != null) {
        setSetting('mobile_app_release_notes', String(input.release_notes || '').trim());
    }

    let manifest = null;
    // Versi baru hanya boleh masuk manifest jika APK versi itu sudah ada dan utuh.
    // latest.apk lama tidak boleh dipakai untuk mengiklankan versi yang belum selesai dibuild.
    if (input.update_manifest === true) {
        const apkName = input.apk_file_name || `kalimasada-mobile-${versionName}.apk`;
        const apkPath = path.join(PUBLIC_APK_DIR, apkName);
        if (apkFileLooksReady(versionedApkPath(versionName)) && apkFileLooksReady(apkPath)) {
            manifest = writePublishManifest({
                versionName,
                versionCode,
                apkFileName: apkName,
                releaseNotes: input.release_notes,
                forceUpdate: input.force_update
            });
        }
    }

    return {
        api_url: apiUrl,
        app_name: appName,
        version_name: versionName,
        version_code: versionCode,
        manifest
    };
}

function ensureBuildCacheDirs() {
    for (const dir of [GRADLE_USER_HOME, PUB_CACHE_DIR]) {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    }
}

function buildCommandEnv() {
    ensureBuildCacheDirs();
    const androidSdk =
        String(process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '').trim() ||
        (fs.existsSync(DEFAULT_ANDROID_SDK_PATH) ? DEFAULT_ANDROID_SDK_PATH : '');
    const javaHome =
        String(process.env.JAVA_HOME || '').trim() ||
        (fs.existsSync('/usr/lib/jvm/java-17-openjdk-amd64') ? '/usr/lib/jvm/java-17-openjdk-amd64' : '');
    const pathParts = [process.env.PATH || ''];
    if (javaHome) pathParts.unshift(path.join(javaHome, 'bin'));
    if (androidSdk) {
        pathParts.unshift(
            path.join(androidSdk, 'platform-tools'),
            path.join(androidSdk, 'cmdline-tools', 'latest', 'bin')
        );
    }
    const env = {
        ...process.env,
        FLUTTER_SUPPRESS_ANALYTICS: 'true',
        GRADLE_USER_HOME: GRADLE_USER_HOME,
        PUB_CACHE: PUB_CACHE_DIR,
        PATH: pathParts.filter(Boolean).join(path.delimiter),
        // Gradle daemon + cache (jangan set CI=true — memperlambat build)
        ORG_GRADLE_PROJECT_org_gradle_daemon: 'true',
        ORG_GRADLE_PROJECT_org_gradle_parallel: 'true',
        ORG_GRADLE_PROJECT_org_gradle_caching: 'true',
        ORG_GRADLE_PROJECT_org_gradle_configureondemand: 'true',
        ORG_GRADLE_PROJECT_org_gradle_jvmargs: '-Xmx4096m -XX:MaxMetaspaceSize=512m -Dkotlin.daemon.jvm.options=-Xmx2048m',
        ORG_GRADLE_PROJECT_kotlin_incremental: 'true'
    };
    if (androidSdk) {
        env.ANDROID_HOME = androidSdk;
        env.ANDROID_SDK_ROOT = androidSdk;
    }
    if (javaHome) env.JAVA_HOME = javaHome;
    return env;
}

function runCommand(cmd, args, cwd, onLine) {
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, {
            cwd,
            env: buildCommandEnv(),
            shell: false
        });
        activeBuildChild = child;

        const handle = (buf) => {
            const s = buf.toString();
            s.split('\n').forEach((line) => {
                if (line.trim()) {
                    onLine(line);
                }
            });
        };

        child.stdout.on('data', handle);
        child.stderr.on('data', handle);
        child.on('error', (err) => {
            activeBuildChild = null;
            reject(err);
        });
        child.on('close', (code) => {
            activeBuildChild = null;
            if (code === 0) resolve();
            else reject(new Error(`Perintah gagal (exit ${code}): ${cmd} ${args.join(' ')}`));
        });
    });
}

async function startAndroidApkBuild(options = {}) {
    const st = readBuildStatus();
    if (st.status === 'running') {
        throw new Error('Build sedang berjalan. Tunggu selesai atau batalkan dulu.');
    }

    const cfg = readMobileBuildConfig();
    const versionName = options.version_name || cfg.version_name;
    const versionCode = normalizeBuildNumber(options.version_code || cfg.version_code);
    const releaseNotes = options.release_notes != null ? options.release_notes : cfg.release_notes;

    const flutterPath = resolveFlutterExec(resolveFlutterPathSetting(options.flutter_path || cfg.flutter_path));

    writeBuildStatus({
        status: 'running',
        started_at: new Date().toISOString(),
        finished_at: null,
        error: null,
        apk_path: null,
        logs: []
    });
    holdOtaUntilBuildFinishes();
    appendBuildLog('Notifikasi update ditahan sampai APK selesai dan lolos validasi.');

    try {
        if (String(options.version_code || cfg.version_code) !== String(versionCode)) {
            appendBuildLog(
                `Build number disesuaikan ke ${versionCode} (min ${resolveMinimumBuildNumber() + 1} untuk update dari app ${MIN_KNOWN_PRODUCTION_BUILD}+)`
            );
        }

        writeAndroidKeyProperties();
        appendBuildLog('Keystore OK — signing release dengan sertifikat baseline OTA');

        saveMobileBuildConfig({
            api_url: options.api_url || cfg.api_url,
            app_name: options.app_name || cfg.app_name,
            version_name: versionName,
            version_code: versionCode,
            release_notes: releaseNotes,
            force_update: options.force_update,
            flutter_path: options.flutter_path || cfg.flutter_path,
            update_manifest: false
        });

        const readiness = readBuildReadiness();
        if (!readiness.flutter.exists) {
            throw new Error(readiness.items.find((i) => i.id === 'flutter')?.detail || 'Flutter SDK belum siap');
        }
        if (!readiness.java.ready) {
            throw new Error('Java JDK 17 belum siap. Jalankan public/mobile-app/setup-android-build.sh');
        }
        if (!readiness.android_sdk.ready) {
            throw new Error('Android SDK belum siap. Jalankan public/mobile-app/setup-android-build.sh');
        }

        appendBuildLog(`Memulai build APK v${versionName}+${versionCode}`);
        appendBuildLog(`Flutter: ${flutterPath}`);

        if (!fs.existsSync(MOBILE_DIR)) {
            throw new Error('Folder billing_kalimasada_mobile tidak ada');
        }

        assertProductionPackageConfig();

        appendBuildLog('flutter pub get …');
        await runCommand(flutterPath, ['pub', 'get'], MOBILE_DIR, appendBuildLog);

        appendBuildLog('flutter build apk --release --flavor production (universal ~70 MB) …');
        await runCommand(flutterPath, BUILD_APK_ARGS, MOBILE_DIR, appendBuildLog);

        const builtApk = path.join(MOBILE_DIR, BUILT_RELEASE_APK_REL);
        const apkMeta = validateBuiltApk(builtApk);

        if (!fs.existsSync(PUBLIC_APK_DIR)) {
            fs.mkdirSync(PUBLIC_APK_DIR, { recursive: true });
        }
        const outName = `kalimasada-mobile-${versionName}.apk`;
        const dest = path.join(PUBLIC_APK_DIR, outName);
        fs.copyFileSync(builtApk, dest);

        const latestDest = path.join(PUBLIC_APK_DIR, OTA_LATEST_APK_NAME);
        fs.copyFileSync(builtApk, latestDest);

        const manifest = writePublishManifest({
            versionName,
            versionCode,
            apkFileName: outName,
            releaseNotes,
            forceUpdate: !!options.force_update
        });

        const mobileApiBase = getMobileApiBaseUrl() || getPublicAppBaseUrl();
        const otaApkAbs = `${mobileApiBase}${manifest.apk_url}`;
        const otaManifestAbs = `${mobileApiBase}/api/mobile-adapter/app-update/manifest`;

        writeBuildStatus({
            status: 'success',
            finished_at: new Date().toISOString(),
            apk_path: dest,
            apk_url: manifest.apk_url,
            apk_download_url: manifest.apk_url,
            apk_size_mb: apkMeta.size_mb,
            ota_apk_url: otaApkAbs,
            ota_manifest_url: otaManifestAbs,
            version: versionName,
            build_number: versionCode,
            error: null
        });
        clearOtaHold();
        appendBuildLog(`Selesai. APK: ${dest}`);
        appendBuildLog(`OTA APK: ${otaApkAbs}`);
        appendBuildLog(`OTA manifest: ${otaManifestAbs}`);
        appendBuildLog(`Pelanggan dapat update dari aplikasi (cek versi ${versionName}+${versionCode}).`);

        return { success: true, apk_path: dest, manifest };
    } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        restoreLastSuccessfulManifest();
        clearOtaHold();
        writeBuildStatus({
            status: 'failed',
            finished_at: new Date().toISOString(),
            error: msg
        });
        appendBuildLog(`ERROR: ${msg}`);
        appendBuildLog('Build gagal. Notifikasi update versi baru tidak dipublikasikan.');
        throw err;
    }
}

function cancelActiveBuild() {
    const st = readBuildStatus();
    let killed = false;

    if (activeBuildChild && !activeBuildChild.killed) {
        try {
            activeBuildChild.kill('SIGTERM');
            killed = true;
        } catch (_) {}
        activeBuildChild = null;
    }

    // Bersihkan status "running" yatim (proses mati / restart server / cancel sebelumnya gagal)
    if (killed || st.status === 'running') {
        restoreLastSuccessfulManifest();
        clearOtaHold();
        writeBuildStatus({
            status: 'cancelled',
            finished_at: new Date().toISOString(),
            error: killed ? null : 'Build dibatalkan (proses sudah tidak aktif / status macet).'
        });
        appendBuildLog(killed ? 'Build dibatalkan.' : 'Build dibatalkan — status macet dibersihkan.');
        appendBuildLog('Notifikasi update versi baru tidak dipublikasikan.');
        return true;
    }

    return false;
}

module.exports = {
    readMobileBuildConfig,
    saveMobileBuildConfig,
    startAndroidApkBuild,
    readBuildStatus,
    readClientUpdateManifest,
    cancelActiveBuild,
    readKeystoreStatus,
    writeAndroidKeyProperties,
    bootstrapKeystore,
    adoptCurrentKeystoreAsBaseline,
    readBuildReadiness,
    normalizeBuildNumber,
    getDefaultFlutterSdkPath,
    resolveFlutterPathSetting,
    assertProductionPackageConfig,
    EXPECTED_PRODUCTION_PACKAGE,
    MOBILE_DIR,
    PUBLIC_APK_DIR,
    KEYSTORE_FILE,
    DEFAULT_FLUTTER_SDK_PATH
};
