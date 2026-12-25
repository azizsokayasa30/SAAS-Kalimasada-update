#!/bin/bash
# Full VPS backup → upload ke Google Drive (rclone).
#
# Prasyarat:
#   1. rclone remote "gdrive" sudah dikonfigurasi (lihat README-BACKUP-GDRIVE.md)
#   2. Folder tujuan ada di Drive
#
# Usage (root):
#   bash scripts/backup-to-gdrive.sh
#
# Env (opsional):
#   RCLONE_REMOTE=gdrive
#   GDRIVE_PATH=Backup-Kalimasada/billing-vps
#   OUT_DIR=/root
#   KEEP_LOCAL=1          # 1=biarkan arsip lokal setelah upload (default)
#   KEEP_RUNNING=0        # diteruskan ke vps-full-backup.sh
#   KEEP_REMOTE=3         # sisakan N backup terbaru di Drive (0=tidak hapus)
#   SKIP_BACKUP=0         # 1=hanya upload arsip lokal terbaru (tanpa buat baru)
#   APP_DIR=/root/Saas-Kalimasada_Inti_Sarana

set -euo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  echo "ERROR: jalankan sebagai root (sudo)." >&2
  exit 1
fi

# Muat path Drive dari setup sebelumnya (jika ada)
if [[ -f /etc/kalimasada-backup/gdrive.env ]]; then
  # shellcheck disable=SC1091
  set -a
  source /etc/kalimasada-backup/gdrive.env
  set +a
fi

APP_DIR="${APP_DIR:-/root/Saas-Kalimasada_Inti_Sarana}"
OUT_DIR="${OUT_DIR:-/root}"
RCLONE_REMOTE="${RCLONE_REMOTE:-gdrive}"
GDRIVE_PATH="${GDRIVE_PATH:-Backup-Kalimasada/billing-vps}"
KEEP_LOCAL="${KEEP_LOCAL:-1}"
KEEP_RUNNING="${KEEP_RUNNING:-0}"
KEEP_REMOTE="${KEEP_REMOTE:-3}"
SKIP_BACKUP="${SKIP_BACKUP:-0}"
LOG_DIR="${LOG_DIR:-/var/log}"
LOG_FILE="${LOG_DIR}/kalimasada-backup-gdrive.log"

REMOTE_DEST="${RCLONE_REMOTE}:${GDRIVE_PATH}"

log() { echo "[$(date '+%F %T')] $*" | tee -a "$LOG_FILE"; }

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    log "ERROR: perintah '$1' tidak ditemukan"
    exit 1
  fi
}

need_cmd rclone
need_cmd sha256sum

if ! rclone listremotes 2>/dev/null | grep -qx "${RCLONE_REMOTE}:"; then
  log "ERROR: rclone remote '${RCLONE_REMOTE}' belum dikonfigurasi."
  log "Jalankan: bash ${APP_DIR}/scripts/setup-gdrive-rclone.sh"
  exit 1
fi

ARCHIVE=""
SHA_FILE=""
MANIFEST=""

if [[ "$SKIP_BACKUP" == "1" ]]; then
  ARCHIVE="$(ls -1t "${OUT_DIR}"/vps-full-*.tar.zst 2>/dev/null | head -1 || true)"
  if [[ -z "$ARCHIVE" ]]; then
    ARCHIVE="$(ls -1t "${OUT_DIR}"/vps-full-*.tar.gz 2>/dev/null | head -1 || true)"
  fi
  if [[ -z "$ARCHIVE" || ! -s "$ARCHIVE" ]]; then
    log "ERROR: tidak ada arsip vps-full-* di ${OUT_DIR}"
    exit 1
  fi
  SHA_FILE="${ARCHIVE}.sha256"
  base="${ARCHIVE%.tar.zst}"
  base="${base%.tar.gz}"
  MANIFEST="${base}.MANIFEST.txt"
  log "SKIP_BACKUP=1 — pakai arsip lokal: $ARCHIVE"
else
  log "=== Mulai full backup ==="
  KEEP_RUNNING="$KEEP_RUNNING" OUT_DIR="$OUT_DIR" APP_DIR="$APP_DIR" \
    bash "${APP_DIR}/scripts/vps-full-backup.sh" | tee -a "$LOG_FILE"

  ARCHIVE="$(ls -1t "${OUT_DIR}"/vps-full-*.tar.zst 2>/dev/null | head -1 || true)"
  if [[ -z "$ARCHIVE" ]]; then
    ARCHIVE="$(ls -1t "${OUT_DIR}"/vps-full-*.tar.gz 2>/dev/null | head -1 || true)"
  fi
  if [[ -z "$ARCHIVE" || ! -s "$ARCHIVE" ]]; then
    log "ERROR: backup selesai tapi arsip tidak ditemukan di ${OUT_DIR}"
    exit 1
  fi
  SHA_FILE="${ARCHIVE}.sha256"
  base="${ARCHIVE%.tar.zst}"
  base="${base%.tar.gz}"
  MANIFEST="${base}.MANIFEST.txt"
fi

if [[ ! -f "$SHA_FILE" ]]; then
  log "Buat checksum SHA256..."
  sha256sum "$ARCHIVE" | tee "$SHA_FILE" | tee -a "$LOG_FILE"
fi

log "=== Upload ke Google Drive: ${REMOTE_DEST} ==="
rclone mkdir "${REMOTE_DEST}" 2>/dev/null || true

upload_one() {
  local f="$1"
  [[ -f "$f" ]] || return 0
  log "Upload: $(basename "$f") ($(du -h "$f" | awk '{print $1}'))"
  rclone copy "$f" "${REMOTE_DEST}/" \
    --progress \
    --drive-chunk-size 64M \
    --retries 5 \
    --low-level-retries 10 \
    --log-file "$LOG_FILE" \
    --log-level INFO
}

upload_one "$ARCHIVE"
upload_one "$SHA_FILE"
upload_one "$MANIFEST"

log "Verifikasi remote..."
rclone ls "${REMOTE_DEST}/" | tee -a "$LOG_FILE" || true

if [[ "$KEEP_REMOTE" =~ ^[0-9]+$ ]] && [[ "$KEEP_REMOTE" -gt 0 ]]; then
  log "Retensi remote: sisakan ${KEEP_REMOTE} arsip terbaru"
  mapfile -t remote_archives < <(
    rclone lsf "${REMOTE_DEST}/" --files-only 2>/dev/null \
      | grep -E '^vps-full-.*\.tar\.(zst|gz)$' \
      | sort -r
  )
  if [[ "${#remote_archives[@]}" -gt "$KEEP_REMOTE" ]]; then
    for old in "${remote_archives[@]:$KEEP_REMOTE}"; do
      log "Hapus remote lama: $old"
      rclone delete "${REMOTE_DEST}/${old}" || true
      rclone delete "${REMOTE_DEST}/${old}.sha256" 2>/dev/null || true
      stem="${old%.tar.zst}"
      stem="${stem%.tar.gz}"
      rclone delete "${REMOTE_DEST}/${stem}.MANIFEST.txt" 2>/dev/null || true
    done
  fi
fi

if [[ "$KEEP_LOCAL" != "1" ]]; then
  log "Hapus arsip lokal (KEEP_LOCAL=0)"
  rm -f "$ARCHIVE" "$SHA_FILE"
  [[ -f "$MANIFEST" ]] && rm -f "$MANIFEST"
fi

log "=== SELESAI — backup ada di ${REMOTE_DEST} ==="
log "Arsip: $(basename "$ARCHIVE")"
exit 0
