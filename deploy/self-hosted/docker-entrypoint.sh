#!/bin/sh
set -eu

if [ "$(id -u)" -eq 0 ]; then
  backend="$(printf '%s' "${USERBASE_STORAGE_BACKEND:-sqlite}" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"

  if [ "$backend" = "sqlite" ]; then
    sqlite_path="$(printf '%s' "${USERBASE_SQLITE_PATH:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    if [ -z "$sqlite_path" ]; then
      sqlite_path="/data/userbase.db"
    fi

    if [ "$sqlite_path" != ":memory:" ]; then
      data_dir="$(dirname "$sqlite_path")"

      if [ ! -d "$data_dir" ]; then
        mkdir -p "$data_dir"
      fi

      # Ensure fresh named volumes, root-owned host bind-mounts, and PaaS disks
      # are writable by UID/GID 1001 (userbase) before dropping privileges.
      # Skip "/" and directories already writable by UID 1001 (e.g. "/tmp" or root_squash NFS).
      if [ "$data_dir" != "/" ] && ! setpriv --reuid=1001 --regid=1001 --clear-groups -- test -w "$data_dir"; then
        chown 1001:1001 "$data_dir"
      fi

      # Also fix ownership on any pre-populated SQLite files copied onto the volume as root.
      for db_file in "$sqlite_path" "${sqlite_path}-wal" "${sqlite_path}-shm" "${sqlite_path}-journal"; do
        if [ -e "$db_file" ] && ! setpriv --reuid=1001 --regid=1001 --clear-groups -- test -w "$db_file"; then
          chown 1001:1001 "$db_file"
        fi
      done
    fi
  fi

  export HOME=/app
  exec setpriv --reuid=1001 --regid=1001 --clear-groups -- "$@"
fi

exec "$@"
