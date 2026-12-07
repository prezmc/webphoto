#!/bin/sh
# WebPhoto container entrypoint.
#
# Mode A (most setups): the NAS share is already mounted at STORAGE_ROOT
#   (/photos) by the host, the container platform (e.g. a hosting panel's
#   built-in SMB mount) or a Docker CIFS volume. Nothing to mount here.
# Mode B: mount the share from inside the container. Set SMB_SHARE
#   (e.g. //192.168.1.10/photos) plus SMB_USERNAME / SMB_PASSWORD and run the
#   container with cap_add: [SYS_ADMIN, DAC_READ_SEARCH].
#
# PUID / PGID: the user/group the app runs as (default 1000:1000). Set these to
# the owner of the files on the mounted share if WebPhoto reports the storage
# as read-only (permission denied).
set -eu

PUID="${PUID:-$(id -u node)}"
PGID="${PGID:-$(id -g node)}"

if [ "$(id -u)" = "0" ]; then
  if [ -n "${SMB_SHARE:-}" ]; then
    if mountpoint -q "${STORAGE_ROOT}"; then
      echo "[entrypoint] ${STORAGE_ROOT} is already a mount point; skipping SMB mount"
    else
      CRED=/run/smb-credentials
      umask 077
      {
        echo "username=${SMB_USERNAME:-guest}"
        echo "password=${SMB_PASSWORD:-}"
        [ -n "${SMB_DOMAIN:-}" ] && echo "domain=${SMB_DOMAIN}"
      } > "$CRED"
      OPTS="credentials=${CRED},uid=${PUID},gid=${PGID},file_mode=0664,dir_mode=0775,iocharset=utf8,vers=${SMB_VERSION:-3.0},noserverino,nounix"
      [ -n "${SMB_EXTRA_OPTS:-}" ] && OPTS="${OPTS},${SMB_EXTRA_OPTS}"
      echo "[entrypoint] mounting ${SMB_SHARE} at ${STORAGE_ROOT} (SMB ${SMB_VERSION:-3.0})"
      mkdir -p "${STORAGE_ROOT}"
      if ! mount -t cifs "${SMB_SHARE}" "${STORAGE_ROOT}" -o "${OPTS}"; then
        echo "[entrypoint] WARNING: SMB mount failed — WebPhoto will start in storage-offline mode" >&2
      fi
      rm -f "$CRED"
    fi
  elif mountpoint -q "${STORAGE_ROOT}" 2>/dev/null; then
    echo "[entrypoint] using pre-mounted storage at ${STORAGE_ROOT}"
  else
    echo "[entrypoint] WARNING: ${STORAGE_ROOT} is not a mount point — is the NAS share mounted there?" >&2
  fi

  mkdir -p "${CACHE_DIR}" "${DATA_DIR}"
  chown -R "${PUID}:${PGID}" "${CACHE_DIR}" "${DATA_DIR}" 2>/dev/null || true
  echo "[entrypoint] running as uid=${PUID} gid=${PGID}"
  exec setpriv --reuid="${PUID}" --regid="${PGID}" --clear-groups "$@"
fi

exec "$@"
