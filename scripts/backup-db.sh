#!/usr/bin/env bash
# Nightly encrypted database backup for OneJobs CRM.
#   1. pg_dump -> gzip -> AES-256 encrypt, written to /var/backups/onejobs
#   2. copy the encrypted file to Google Drive (rclone remote "gdrive")
#   3. keep 14 days on the server and 30 days on Drive
# Needs: /root/.onejobs-backup-pass (the encryption passphrase, chmod 600) and an rclone remote called gdrive.
# Restore steps: docs/backup.md
set -euo pipefail

ENV_FILE=/var/www/onejobs-crm/server/.env
DIR=/var/backups/onejobs
PASS_FILE=/root/.onejobs-backup-pass
REMOTE=gdrive:onejobs-backups
LOG=/var/log/onejobs-backup.log

log() { echo "$(date '+%F %T') $*" | tee -a "$LOG"; }
trap 'log "FAILED (line $LINENO)"' ERR

[ -r "$PASS_FILE" ] || { log "missing $PASS_FILE"; exit 1; }
DB_URL=$(grep -oP '^DATABASE_URL=\K.*' "$ENV_FILE")
[ -n "$DB_URL" ] || { log "DATABASE_URL not found in $ENV_FILE"; exit 1; }

mkdir -p "$DIR"; chmod 700 "$DIR"
FILE="$DIR/onejobs_$(date +%F_%H%M).sql.gz.enc"

pg_dump "$DB_URL" | gzip | openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$PASS_FILE" -out "$FILE"

# a dump of this database is never tiny: refuse an empty / broken file
SIZE=$(stat -c %s "$FILE")
if [ "$SIZE" -lt 20000 ]; then log "dump suspiciously small ($SIZE bytes), removing"; rm -f "$FILE"; exit 1; fi

rclone copy "$FILE" "$REMOTE"
log "OK $(basename "$FILE") $SIZE bytes, copied to Drive"

find "$DIR" -name 'onejobs_*.enc' -mtime +14 -delete
rclone delete "$REMOTE" --min-age 30d >/dev/null 2>&1 || log "warning: could not prune old Drive copies"
