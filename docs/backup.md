# Database backup (nightly, encrypted, to Google Drive)

`scripts/backup-db.sh` runs every night at 03:00 server time. Each run makes one file,
`onejobs_YYYY-MM-DD_HHMM.sql.gz.enc`: a full PostgreSQL dump, gzipped, then encrypted with
AES-256. It is copied to the Google Drive folder `onejobs-backups`. The server keeps the last
14 days, Drive keeps the last 30. Log: `/var/log/onejobs-backup.log`.

**The passphrase in `/root/.onejobs-backup-pass` is the only way to open a backup.** Keep a copy
of it somewhere that is NOT this server (password manager). If the server is lost and the
passphrase is lost with it, the backups are useless.

## Check that it works
    tail -n 5 /var/log/onejobs-backup.log        # last line should say OK
    ls -lh /var/backups/onejobs                   # today's file, a few MB
    rclone ls gdrive:onejobs-backups              # same file on Drive

## Restore (into an empty database, e.g. on a new server)
    # 1. get the file (from Drive: rclone copy gdrive:onejobs-backups/<file> /tmp/ )
    # 2. decrypt + unzip to SQL
    openssl enc -d -aes-256-cbc -pbkdf2 -pass file:/root/.onejobs-backup-pass \
      -in /tmp/onejobs_2026-12-18_0300.sql.gz.enc | gunzip > /tmp/restore.sql
    # 3. load it (database must exist and be empty)
    psql "<DATABASE_URL of the empty database>" -f /tmp/restore.sql
Practise a restore into a throw-away database once, so the first time is not during an emergency.
