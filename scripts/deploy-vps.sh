#!/usr/bin/env bash
set -euo pipefail

# ============================================================================
# Tanage Layer 8 — Hardened VPS Deploy & Automatic Rollback Script
# Usage: bash scripts/deploy-vps.sh <new-image-ref> [expected-build-sha]
#
# Guarantees:
#  1. Captures PREVIOUS_IMAGE safely (handles empty first-time deploys cleanly)
#  2. Persists TANAGE_IMAGE into `.env.production` so reboots keep the active release
#  3. Starts ALL 4 services (`postgres`, `tanage-api`, `tanage-worker`, `caddy`)
#     and reloads Caddy config cleanly
#  4. Polls up to 60s for BOTH `tanage-worker` healthy AND in-container loopback
#     `/api/v1/health/ready` (`ok: true`, `database.ok`, `workerHeartbeat.ok`,
#     `buildShaMatched: true`)
#  5. On failure: prints last 80 log lines of `tanage-api` + `tanage-worker` and
#     automatically rolls back to `PREVIOUS_IMAGE` when non-empty
#  6. On success: prunes unused container images older than 168h (7 days)
# ============================================================================

NEW_IMAGE="${1:-}"
EXPECTED_SHA="${2:-}"

if [[ -z "${NEW_IMAGE}" ]]; then
  echo "[deploy-vps] Usage: $0 <new-image-ref> [expected-build-sha]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="${TANAGE_DEPLOY_DIR:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
COMPOSE_FILE="${TANAGE_COMPOSE_FILE:-${DEPLOY_DIR}/docker-compose.prod.yml}"
ENV_FILE="${TANAGE_ENV_FILE:-${DEPLOY_DIR}/.env.production}"

if [[ ! -f "${COMPOSE_FILE}" ]]; then
  echo "[deploy-vps] Missing Compose file: ${COMPOSE_FILE}" >&2
  exit 1
fi

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "[deploy-vps] Missing ${ENV_FILE}. Copy .env.production.example -> .env.production first." >&2
  exit 1
fi

if grep -qE '^(POSTGRES_PASSWORD|BETTER_AUTH_SECRET|BACKUP_ENCRYPTION_KEY)=replace-with-' "${ENV_FILE}"; then
  echo "[deploy-vps] ERROR: ${ENV_FILE} still contains placeholder secret values (replace-with-*). Generate real secrets before deploying." >&2
  exit 1
fi

is_placeholder_image() {
  local img="$1"
  [[ "${img}" == ghcr.io/owner/* || "${img}" == ghcr.io/your-github-username/* ]]
}

read_env_image() {
  local line
  line="$(grep -E '^TANAGE_IMAGE=' "${ENV_FILE}" | tail -n 1 || true)"
  echo "${line#TANAGE_IMAGE=}"
}

persist_env_image() {
  local target_image="$1"
  local tmp_file
  tmp_file="$(mktemp "${ENV_FILE}.tmp.XXXXXX")"
  if grep -qE '^TANAGE_IMAGE=' "${ENV_FILE}"; then
    awk -v img="${target_image}" '
      BEGIN { replaced = 0 }
      /^TANAGE_IMAGE=/ { print "TANAGE_IMAGE=" img; replaced = 1; next }
      { print }
      END { if (!replaced) print "TANAGE_IMAGE=" img }
    ' "${ENV_FILE}" > "${tmp_file}"
  else
    cat "${ENV_FILE}" > "${tmp_file}"
    printf '\nTANAGE_IMAGE=%s\n' "${target_image}" >> "${tmp_file}"
  fi
  chmod 600 "${tmp_file}"
  mv "${tmp_file}" "${ENV_FILE}"
}

dc() {
  docker compose --env-file "${ENV_FILE}" -f "${COMPOSE_FILE}" "$@"
}

# Capture previous image from running tanage-api container first, else from .env.production
RUNNING_IMAGE=""
API_CID="$(dc ps -q tanage-api 2>/dev/null || true)"
if [[ -n "${API_CID}" ]]; then
  RUNNING_IMAGE="$(docker inspect --format='{{.Config.Image}}' "${API_CID}" 2>/dev/null || true)"
fi
ENV_IMAGE="$(read_env_image)"
if [[ -n "${ENV_IMAGE}" ]] && is_placeholder_image "${ENV_IMAGE}"; then
  ENV_IMAGE=""
fi
PREVIOUS_IMAGE="${RUNNING_IMAGE:-${ENV_IMAGE}}"

echo "[deploy-vps] Target image  : ${NEW_IMAGE}"
echo "[deploy-vps] Previous image: ${PREVIOUS_IMAGE:-<none (first deploy)>}"
if [[ -n "${EXPECTED_SHA}" ]]; then
  echo "[deploy-vps] Expected SHA  : ${EXPECTED_SHA}"
fi

# Persist new release image into `.env.production` for reboot durability
persist_env_image "${NEW_IMAGE}"

echo "[deploy-vps] Pulling target image..."
dc pull tanage-api tanage-worker

echo "[deploy-vps] Starting postgres, tanage-api, tanage-worker & caddy..."
READY_PASSED=0
UP_FAILED=0
if ! dc up -d --remove-orphans postgres tanage-api tanage-worker caddy; then
  echo "[deploy-vps] ERROR: docker compose up failed — proceeding to diagnostics & rollback." >&2
  UP_FAILED=1
fi

if [[ "${UP_FAILED}" == "0" ]]; then
  # Reload Caddyfile without dropping existing TLS connections
  dc exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true

  echo "[deploy-vps] Waiting up to 60s for tanage-worker healthy + loopback /api/v1/health/ready..."

  for attempt in $(seq 1 20); do
    WORKER_CID="$(dc ps -q tanage-worker 2>/dev/null || true)"
    WORKER_HEALTH="unknown"
    if [[ -n "${WORKER_CID}" ]]; then
      WORKER_HEALTH="$(docker inspect --format='{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "${WORKER_CID}" 2>/dev/null || echo "unknown")"
    fi

    API_READY=0
    if dc exec -T -e EXPECTED_SHA="${EXPECTED_SHA}" tanage-api node -e "
      const expectedSha = process.env.EXPECTED_SHA || '';
      fetch('http://127.0.0.1:8787/api/v1/health/ready')
        .then(async (r) => {
          const j = await r.json();
          const checks = j.details && j.details.checks;
          const shaOk = !expectedSha || (j.details && j.details.buildSha === expectedSha);
          const ok =
            r.ok &&
            j.ok === true &&
            checks &&
            checks.database && checks.database.ok === true &&
            checks.workerHeartbeat && checks.workerHeartbeat.ok === true &&
            checks.workerHeartbeat.buildShaMatched === true &&
            shaOk;
          process.exit(ok ? 0 : 1);
        })
        .catch(() => process.exit(1));
    " >/dev/null 2>&1; then
      API_READY=1
    fi

    if [[ "${WORKER_HEALTH}" == "healthy" && "${API_READY}" == "1" ]]; then
      READY_PASSED=1
      echo "[deploy-vps] Deployment verified healthy on attempt ${attempt}/20."
      break
    fi

    echo "[deploy-vps] Probe ${attempt}/20: worker=${WORKER_HEALTH}, ready=${API_READY}"
    sleep 3
  done
fi

if [[ "${READY_PASSED}" != "1" ]]; then
  echo "[deploy-vps] ERROR: Deployment readiness verification failed!" >&2
  echo "==================== LAST 80 LINES: tanage-api ====================" >&2
  dc logs --tail 80 tanage-api >&2 || true
  echo "=================== LAST 80 LINES: tanage-worker ==================" >&2
  dc logs --tail 80 tanage-worker >&2 || true

  if [[ -n "${PREVIOUS_IMAGE}" && "${PREVIOUS_IMAGE}" != "${NEW_IMAGE}" ]]; then
    echo "[deploy-vps] Rolling back to PREVIOUS_IMAGE=${PREVIOUS_IMAGE}..." >&2
    persist_env_image "${PREVIOUS_IMAGE}"
    dc up -d --no-deps tanage-api tanage-worker || true
    echo "[deploy-vps] Rollback triggered. Inspect logs above before re-deploying." >&2
  else
    echo "[deploy-vps] No distinct PREVIOUS_IMAGE available for rollback (initial deploy)." >&2
  fi
  exit 1
fi

echo "[deploy-vps] Pruning unused Docker images older than 168h..."
docker image prune -af --filter "until=168h" || true
echo "[deploy-vps] Deploy complete."
