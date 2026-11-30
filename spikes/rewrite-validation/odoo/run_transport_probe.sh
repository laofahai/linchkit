#!/usr/bin/env bash
set -euo pipefail

fixture_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$fixture_dir/../../.." && pwd)"
luyun="$(cd "${1:-$repo/../LUYUN-ODOO}" && pwd)"
scratch="$(mktemp -d "$fixture_dir/.transport-scratch.XXXXXX")"
project="linchkit-transport-$(basename "$scratch" | sed 's/.*\.//' | tr '[:upper:]' '[:lower:]')"
export LK_TRANSPORT_SOURCE="$luyun"
export LK_TRANSPORT_FIXTURE="$fixture_dir"
export LK_TRANSPORT_SEEDS="$scratch/capacity_partners_data.xml"

if docker compose version >/dev/null 2>&1; then
  compose_engine=(docker compose)
else
  compose_engine=(docker-compose)
fi
compose() {
  "${compose_engine[@]}" --env-file /dev/null -f "$scratch/compose.yaml" -p "$project" "$@"
}
cleanup() {
  if [ -f "$scratch/compose.yaml" ]; then
    compose down --volumes >/dev/null 2>&1 || true
  fi
  rm -f "$LK_TRANSPORT_SEEDS" "$scratch/compose.yaml"
  rmdir "$scratch"
}
trap cleanup EXIT

python3 "$fixture_dir/prepare_capacity_seed.py" \
  "$luyun/addons/luyun_transport_capacity" "$LK_TRANSPORT_SEEDS"
cat >"$scratch/compose.yaml" <<'YAML'
services:
  postgres:
    image: pgvector/pgvector:pg17
    environment:
      POSTGRES_DB: lk_transport_fixture
      POSTGRES_USER: odoo
      POSTGRES_PASSWORD: lk-disposable-fixture
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "odoo", "-d", "lk_transport_fixture"]
      interval: 2s
      timeout: 3s
      retries: 20
    tmpfs: ["/var/lib/postgresql/data"]
  odoo:
    image: crpi-poxgas44ln3y21i3.cn-hangzhou.personal.cr.aliyuncs.com/laofahai/ocb@sha256:aa95b6b62b535075802327e51502ba98fa7363a69eaf23b848d408a823046f29
    platform: linux/amd64
    environment:
      LK_RESULT: /tmp/lk-transport-proof
      OTEL_SDK_DISABLED: 'true'
      PYTHONDONTWRITEBYTECODE: '1'
    volumes:
      - "${LK_TRANSPORT_SOURCE}/addons:/mnt/custom:ro"
      - "${LK_TRANSPORT_SOURCE}/addons_third_party:/mnt/third-party:ro"
      - "${LK_TRANSPORT_SOURCE}/addons_oca:/mnt/oca:ro"
      - "${LK_TRANSPORT_FIXTURE}/addons:/mnt/probe:ro"
      - "${LK_TRANSPORT_SEEDS}:/mnt/custom/luyun_transport_capacity/data/capacity_partners_data.xml:ro"
    entrypoint:
      - /bin/sh
      - -ec
      - |
        addons=/mnt/probe,/mnt/custom,/mnt/third-party,/opt/ocb/addons,/opt/ocb/odoo/addons
        for repository in /mnt/oca/*; do
          if [ -d "$$repository" ]; then addons="$$addons,$$repository"; fi
        done
        run_odoo() {
          /opt/ocb/odoo-bin --db_host=postgres --db_user=odoo --db_password=lk-disposable-fixture \
            -d lk_transport_fixture --data-dir=/var/lib/odoo --addons-path="$$addons" \
            --without-demo=all --stop-after-init --max-cron-threads=0 --log-level=warn "$$@"
        }
        # The transport model reads the partner display field provided by this site addon.
        run_odoo -i luyun_customize --load-language=zh_CN
        run_odoo -i lk_dispatch_probe --test-tags=lk_real_transport --log-handler=odoo.tests.result:INFO
        test -s "$$LK_RESULT"
        cat "$$LK_RESULT"
        printf '\n'
networks:
  default:
    internal: true
YAML

compose up -d --wait --wait-timeout 45 postgres
compose run -T --rm --no-deps --pull never odoo
