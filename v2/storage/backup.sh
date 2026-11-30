#!/usr/bin/env bash
set -euo pipefail
umask 077

directory="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
if docker compose version >/dev/null 2>&1; then
  compose=(docker compose)
else
  compose=(docker-compose)
fi
compose+=(--env-file /dev/null -f "$directory/compose.yaml" -p "${LINCHKIT_COMPOSE_PROJECT:-linchkit-v2}")

case "${1:-}" in
  backup)
    database="${LINCHKIT_DB_NAME:-linchkit}"
    if [[ $# != 2 || -e "$2" || -L "$2" || ! "$database" =~ ^[a-z][a-z0-9_]{0,62}$ ]]; then
      printf '%s\n' 'Usage: backup.sh backup NEW_ARCHIVE' >&2
      exit 2
    fi
    archive="$2"
    temporary="$(mktemp -- "${archive}.tmp.XXXXXX")"
    trap 'rm -f -- "$temporary"' EXIT
    "${compose[@]}" exec -T postgres pg_dump --format=custom --no-owner --no-privileges \
      --username=linchkit --dbname="$database" > "$temporary"
    ln -- "$temporary" "$archive"
    ;;
  restore)
    if [[ $# != 3 || ! -f "$2" || ! "$3" =~ ^[a-z][a-z0-9_]{0,62}$ ]]; then
      printf '%s\n' 'Usage: backup.sh restore ARCHIVE NEW_DATABASE_NAME' >&2
      exit 2
    fi
    archive="$2"
    target="$3"
    "${compose[@]}" exec -T postgres pg_restore --list < "$archive" >/dev/null
    "${compose[@]}" exec -T postgres createdb --username=linchkit -- "$target"
    "${compose[@]}" exec -T postgres pg_restore --single-transaction --exit-on-error \
      --no-owner --no-privileges --username=linchkit --dbname="$target" < "$archive"
    ;;
  *)
    printf '%s\n' 'Usage: backup.sh backup NEW_ARCHIVE | restore ARCHIVE NEW_DATABASE_NAME' >&2
    exit 2
    ;;
esac
