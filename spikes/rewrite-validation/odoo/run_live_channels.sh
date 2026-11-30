#!/usr/bin/env bash
set -euo pipefail

# Run from a checkout with Bun dependencies, Docker, both local images and Chrome.
# Default verifies three read channels. --write verifies a scoped Odoo archive and independent read-back.
# --receiving uses the public Odoo/PostgreSQL images and verifies the receiving workflow.
# Append -serve to --receiving or --write (or use --serve) to keep the disposable app available.
case "${1:-}" in ""|--serve|--write|--write-serve|--receiving|--receiving-serve) ;; *) exit 2 ;; esac
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
new_id() { bun -e 'console.log(crypto.randomUUID())'; }
name="lk-live-$(new_id)"
image="crpi-poxgas44ln3y21i3.cn-hangzhou.personal.cr.aliyuncs.com/laofahai/ocb@sha256:aa95b6b62b535075802327e51502ba98fa7363a69eaf23b848d408a823046f29"
db_image=pgvector/pgvector:pg17
pull=never
odoo_cmd=/opt/ocb/odoo-bin
docker_opts=(--pull never --platform linux/amd64)
args=(--data-dir=/var/lib/odoo --db_host=db --db_user=odoo --db_password=lk-local-only -d legacy --max-cron-threads=0 --log-level=error)
if [[ "${1:-}" == --receiving* ]]; then
  image=odoo:18.0
  db_image=postgres:17-alpine
  pull=missing
  odoo_cmd=/usr/bin/odoo
  docker_opts=(--pull missing)
else
  args+=(--addons-path=/opt/ocb/addons,/opt/ocb/odoo/addons)
fi
cleanup() {
  docker rm -fv "$name-odoo" "$name-db" >/dev/null 2>&1 || true
  docker volume rm "$name-files" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker network create "$name" >/dev/null
docker volume create "$name-files" >/dev/null
docker run --pull "$pull" -d --name "$name-db" --network "$name" --network-alias db \
  -p 127.0.0.1::5432 -e POSTGRES_USER=odoo -e POSTGRES_PASSWORD=lk-local-only \
  -e POSTGRES_DB=legacy "$db_image" >/dev/null
for _ in {1..60}; do
  if docker exec "$name-db" pg_isready -h 127.0.0.1 -U odoo -d legacy >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$name-db" createdb -U odoo linchkit
docker run "${docker_opts[@]}" --rm -v "$name-files:/var/lib/odoo" --network "$name" -e OTEL_SDK_DISABLED=true --entrypoint "$odoo_cmd" "$image" "${args[@]}" -i base --without-demo=all --stop-after-init
docker run "${docker_opts[@]}" -v "$name-files:/var/lib/odoo" -d --name "$name-odoo" --network "$name" \
  -e OTEL_SDK_DISABLED=true -p 127.0.0.1::8069 --entrypoint "$odoo_cmd" \
  "$image" "${args[@]}" >/dev/null
odoo_port="$(docker port "$name-odoo" 8069/tcp | cut -d: -f2)"
pg_port="$(docker port "$name-db" 5432/tcp | cut -d: -f2)"
export LINCHKIT_ODOO_URL="http://127.0.0.1:$odoo_port" LINCHKIT_ODOO_DATABASE=legacy LINCHKIT_ODOO_USERNAME=local_reader
export LINCHKIT_ODOO_API_KEY="$(new_id)" LINCHKIT_ODOO_ORGANIZATION=legacy
export LINCHKIT_ODOO_MODEL=res.partner.category LINCHKIT_ODOO_FIELDS=name
export DATABASE_URL="postgres://odoo:lk-local-only@127.0.0.1:$pg_port/linchkit"
for _ in {1..300}; do
  if curl --silent --fail --max-time 4 "$LINCHKIT_ODOO_URL/web/login?db=legacy" >/dev/null; then break; fi
  sleep 1
done
curl --fail --silent --max-time 8 "$LINCHKIT_ODOO_URL/web/login?db=legacy" >/dev/null
if [[ "${1:-}" == --receiving* ]]; then
  export LK_RECEIVING_REVIEWER_KEY="$(new_id)"
  seed="$(docker exec -i -e LINCHKIT_ODOO_API_KEY -e LK_RECEIVING_REVIEWER_KEY "$name-odoo" "$odoo_cmd" shell "${args[@]}" --no-http < "$here/seed_receiving.py")"
  export LK_RECEIVING_IDS="$(sed -n 's/^LK_RECEIVING_IDS=//p' <<< "$seed")"
  test -n "$LK_RECEIVING_IDS"
  cd "$repo"
  bun "$here/live_receiving.ts" "${1:-}" "$name-odoo"
  exit
fi
if [[ "${1:-}" == --write* ]]; then
  export LK_ARCHIVE_EDITOR_KEY="$(new_id)"
  seed="$(docker exec -i -e LINCHKIT_ODOO_API_KEY -e LK_ARCHIVE_EDITOR_KEY "$name-odoo" "$odoo_cmd" shell "${args[@]}" --no-http < "$here/seed_host_action.py")"
  export LK_ARCHIVE_FIXTURE="$(sed -n 's/^LK_ARCHIVE_FIXTURE=//p' <<< "$seed")"
  test -n "$LK_ARCHIVE_FIXTURE"
  cd "$repo"
  bun "$here/live_host_action.ts" "${1:-}"
  exit
fi
seed="$(docker exec -i -e LINCHKIT_ODOO_API_KEY "$name-odoo" "$odoo_cmd" shell "${args[@]}" --no-http < "$here/seed_live_channels.py")"
record_id="$(sed -n 's/^LK_RECORD=\([0-9][0-9]*\)$/\1/p' <<< "$seed")"
test -n "$record_id"
cd "$repo"
bun "$here/live_channels.ts" "$record_id" "$name-odoo" "${1:-}"
