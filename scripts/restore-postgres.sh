#!/usr/bin/env bash
set -euo pipefail

# ============================================================================
# Tanage Layer 8 — Symmetric Encrypted PostgreSQL Restore Wrapper
# Runs inside the `tanage-worker` container (which bundles `postgresql17-client`
# and `dist-server/restore-postgres.mjs`).
#
# Examples:
#   bash scripts/restore-postgres.sh --latest-r2 --verify-only
#   bash scripts/restore-postgres.sh --file /app/.data/backups/tanage-pg-20260101-031500Z.dump.enc --verify-only
#   bash scripts/restore-postgres.sh --latest-r2 --confirm-overwrite
# ============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="${TANAGE_DEPLOY_DIR:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
COMPOSE_FILE="${TANAGE_COMPOSE_FILE:-${PROJECT_DIR}/docker-compose.prod.yml}"
ENV_FILE="${TANAGE_ENV_FILE:-${PROJECT_DIR}/.env.production}"

if [[ $# -eq 0 ]]; then
  echo "Usage: $0 [--file <container-path> | --r2-key <key> | --latest-r2] [--verify-only | --confirm-overwrite]" >&2
  exit 1
fi

if [[ ! -f "${COMPOSE_FILE}" ]]; then
  echo "[restore-postgres.sh] Compose file not found: ${COMPOSE_FILE}" >&2
  exit 1
fi

COMPOSE_ARGS=(-f "${COMPOSE_FILE}")
if [[ -f "${ENV_FILE}" ]]; then
  COMPOSE_ARGS=(--env-file "${ENV_FILE}" "${COMPOSE_ARGS[@]}")
fi

echo "[restore-postgres.sh] Executing symmetric TNGB restore via tanage-worker..."
exec docker compose "${COMPOSE_ARGS[@]}" exec -T tanage-worker \
  node --enable-source-maps dist-server/restore-postgres.mjs "$@"
