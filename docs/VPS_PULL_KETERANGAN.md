# Keterangan pull VPS (kolektor Isolir / tagihan)

Repo: `azizsokayasa30/SAAS-Kalimasada-update` — branch `main`  
Target commit terbaru: **`7bec2b8`**  
PM2: `billing-kalimasada`  
APK **tidak** perlu di-update untuk perubahan di bawah ini (semua backend).

---

## Cara di VPS

```bash
cd /path/ke/SAAS-Kalimasada-update
git pull origin main
pm2 restart billing-kalimasada
git log -3 --oneline
```

Pastikan 3 commit ini ada (urutan dari terbaru):

| Commit    | Ringkas |
|-----------|---------|
| `7bec2b8` | Jarak Isolir → Nonaktif 2 bulan |
| `2b51e1b` | Blokir tagihan bulanan Isolir/Nonaktif |
| `97e0737` | Isolir bulanan + Nonaktif tahunan |

---

## 1. `97e0737` — Isolir bulanan & Nonaktif tahunan

**Keterangan:** Menu Isolir kolektor memakai ledger per bulan. Nonaktif = akumulasi tahunan (tidak reset tiap bulan).

**File:**
- `config/collectorIsolirLedger.js` (baru)
- `config/billing.js`
- `config/platform/tenantStore.js`
- `routes/api/mobileAdapter.js`
- `app.js`

---

## 2. `2b51e1b` — Blokir tagihan Isolir/Nonaktif

**Keterangan:** Pelanggan Isolir / Nonaktif / status bukan aktif **tidak boleh** dapat tagihan bulanan baru (auto generate, scheduler, maupun `createInvoice`). Tagihan lama tidak dihapus.

**File:**
- `config/billing.js`
- `config/scheduler.js`

---

## 3. `7bec2b8` — Jarak Isolir → Nonaktif = 2 bulan

**Keterangan:** Isolir baru pindah ke Nonaktif setelah **2 bulan** kalender. Contoh: isolir Januari → 1 Februari Isolir menu = 0; masuk Nonaktif di Maret. Menu Isolir = ledger **bulan yang dipilih saja** (reset tiap ganti bulan); rekap per bulan tidak hilang.

**File:**
- `config/collectorIsolirLedger.js`

---

## Belum perlu di VPS (masih lokal / belum push)

- Fitur **Lembur** Absensi (Flutter + admin overtime)
- Perubahan mobile lain yang belum di-commit (`attendance_screen`, `task_list_screen`, dll.)

---

## Cek setelah restart

- [ ] `pm2 status` → `billing-kalimasada` online
- [ ] App kolektor → refresh overview Isolir / Nonaktif
- [ ] Generate / cron tagihan tidak membuat invoice baru untuk Isolir
