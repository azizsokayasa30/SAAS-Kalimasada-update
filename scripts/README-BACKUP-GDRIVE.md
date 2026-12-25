# Backup Full Server → Google Drive

Backup hampir seluruh isi VPS billing Kalimasada, lalu upload ke folder Google Drive Anda.

## Yang di-backup

- Aplikasi SaaS + `.env` + `settings.json`
- Database SQLite (`billing.db`, `radius.db`, `sessions.db`)
- Upload / `public/`, WhatsApp session, backup lokal
- FreeRADIUS, Nginx, SSL, PM2, config OS

Detail exclude: lihat `vps-full-backup.sh`.

## Prasyarat

1. Folder Google Drive sudah dibuat (contoh: `Backup-Kalimasada`)
2. Kuota Drive cukup (estimasi arsip **15–25 GB** per backup)
3. Disk VPS bebas ≥ **40 GB** saat packing

## 1. Hubungkan server ke Google Drive (sekali saja)

```bash
cd /root/Saas-Kalimasada_Inti_Sarana
sudo bash scripts/setup-gdrive-rclone.sh "NAMA_FOLDER_ANDA"
```

Ganti `NAMA_FOLDER_ANDA` dengan nama folder Drive yang sudah dibuat.

**Tips Folder ID (opsional, lebih akurat):**  
Buka folder di browser → URL mirip:

`https://drive.google.com/drive/folders/XXXXXXXXXXXX`

Lalu:

```bash
sudo bash scripts/setup-gdrive-rclone.sh "NAMA_FOLDER_ANDA" "XXXXXXXXXXXX"
```

Saat otorisasi Google:
- Login akun Google pemilik folder
- Izinkan rclone mengakses Drive
- Jika server tanpa browser: pilih auto-config **n**, jalankan perintah authorize di PC, tempel token kembali ke server

## 2. Jalankan backup + upload

```bash
sudo bash -c 'set -a; source /etc/kalimasada-backup/gdrive.env; set +a; \
  bash /root/Saas-Kalimasada_Inti_Sarana/scripts/backup-to-gdrive.sh'
```

Atau langsung (pakai default path `Backup-Kalimasada/billing-vps`):

```bash
sudo bash /root/Saas-Kalimasada_Inti_Sarana/scripts/backup-to-gdrive.sh
```

**Downtime:** beberapa menit (service di-stop sementara agar DB konsisten).

## 3. Jadwal otomatis (opsional)

Contoh: setiap Minggu jam 02:00

```bash
sudo crontab -e
```

Tambahkan:

```cron
0 2 * * 0 set -a; source /etc/kalimasada-backup/gdrive.env; set +a; /bin/bash /root/Saas-Kalimasada_Inti_Sarana/scripts/backup-to-gdrive.sh >> /var/log/kalimasada-backup-gdrive.log 2>&1
```

## Env penting

| Env | Default | Keterangan |
|-----|---------|------------|
| `GDRIVE_PATH` | `Backup-Kalimasada/billing-vps` | Path di Drive |
| `KEEP_REMOTE` | `3` | Sisakan N arsip terbaru di Drive |
| `KEEP_LOCAL` | `1` | `0` = hapus arsip lokal setelah upload |
| `SKIP_BACKUP` | `0` | `1` = hanya upload arsip lokal terbaru |
| `KEEP_RUNNING` | `0` | `1` = backup tanpa stop service (kurang aman) |

## Cek hasil

```bash
rclone ls gdrive:Backup-Kalimasada/billing-vps
rclone about gdrive:
tail -f /var/log/kalimasada-backup-gdrive.log
```

## Restore singkat

1. Download arsip dari Drive ke server baru
2. `sudo bash scripts/vps-full-restore.sh /path/ke/vps-full-....tar.zst`

Lihat juga `README-VPS-FULL-MIGRATE.md`.
