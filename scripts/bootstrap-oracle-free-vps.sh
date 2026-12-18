#!/usr/bin/env bash
set -euo pipefail

# ============================================================================
# Tanage Layer 8 — Oracle Cloud Always Free Ubuntu Bootstrap (ARM64 & AMD64)
# Idempotent setup script (run as root or via `sudo bash scripts/bootstrap-oracle-free-vps.sh`):
#  1. Sets system timezone to `Asia/Ho_Chi_Minh`
#  2. Installs Docker Engine + Docker Compose v2 plugin + netfilter-persistent
#  3. Provisions a persistent 2GB `/swapfile` (swappiness=10)
#  4. Inserts iptables & ip6tables ACCEPT rules for 80/tcp, 443/tcp, 443/udp
#     at position 1 of INPUT (ABOVE Oracle Ubuntu's default REJECT rule) and
#     persists them across reboots via `netfilter-persistent save`
#  5. Installs `/etc/cron.d/tanage-backup` (CRON_TZ=Asia/Ho_Chi_Minh, 03:15 VN)
# ============================================================================

if [[ "${EUID}" -ne 0 ]]; then
  echo "[bootstrap] Please run with sudo or as root: sudo bash $0" >&2
  exit 1
fi

DEPLOY_DIR="${TANAGE_DEPLOY_DIR:-/opt/tanage}"
ENV_FILE="${DEPLOY_DIR}/.env.production"
COMPOSE_FILE="${DEPLOY_DIR}/docker-compose.prod.yml"
SWAP_FILE="/swapfile"
SWAP_SIZE_MB=2048
CRON_FILE="/etc/cron.d/tanage-backup"

echo "[bootstrap] 1/5 Configuring timezone Asia/Ho_Chi_Minh..."
if command -v timedatectl >/dev/null 2>&1; then
  timedatectl set-timezone Asia/Ho_Chi_Minh
else
  ln -sf /usr/share/zoneinfo/Asia/Ho_Chi_Minh /etc/localtime
  echo "Asia/Ho_Chi_Minh" > /etc/timezone
fi

echo "[bootstrap] 2/5 Installing Docker Engine, Compose plugin & iptables-persistent..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  gnupg \
  lsb-release \
  cron \
  iptables-persistent \
  netfilter-persistent

if ! command -v docker >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg

  UBUNTU_CODENAME="$(. /etc/os-release && echo "${VERSION_CODENAME}")"
  ARCH="$(dpkg --print-architecture)"
  echo "deb [arch=${ARCH} signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list

  apt-get update -y
  apt-get install -y --no-install-recommends \
    docker-ce \
    docker-ce-cli \
    containerd.io \
    docker-buildx-plugin \
    docker-compose-plugin
fi

systemctl enable --now docker
systemctl enable --now cron

if [[ -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]]; then
  usermod -aG docker "${SUDO_USER}" || true
fi

echo "[bootstrap] 3/5 Provisioning 2GB swapfile..."
if ! swapon --show | grep -q "${SWAP_FILE}"; then
  if [[ ! -f "${SWAP_FILE}" ]]; then
    fallocate -l "${SWAP_SIZE_MB}M" "${SWAP_FILE}" || dd if=/dev/zero of="${SWAP_FILE}" bs=1M count="${SWAP_SIZE_MB}" status=progress
    chmod 600 "${SWAP_FILE}"
    mkswap "${SWAP_FILE}"
  fi
  swapon "${SWAP_FILE}"
fi

if ! grep -q "^${SWAP_FILE} " /etc/fstab; then
  echo "${SWAP_FILE} none swap sw 0 0" >> /etc/fstab
fi

cat <<'EOF' > /etc/sysctl.d/99-tanage-swap.conf
vm.swappiness=10
vm.vfs_cache_pressure=50
EOF
sysctl --system >/dev/null 2>&1 || true

echo "[bootstrap] 4/5 Opening ports 80/tcp, 443/tcp, 443/udp at top of INPUT chain (Oracle Ubuntu firewall fix)..."
ensure_input_rule() {
  local bin="$1"
  local proto="$2"
  local port="$3"

  if ! command -v "${bin}" >/dev/null 2>&1; then
    return 0
  fi

  if ! "${bin}" -C INPUT -p "${proto}" --dport "${port}" -m conntrack --ctstate NEW,ESTABLISHED -j ACCEPT 2>/dev/null; then
    "${bin}" -I INPUT 1 -p "${proto}" --dport "${port}" -m conntrack --ctstate NEW,ESTABLISHED -j ACCEPT
    echo "[bootstrap] Added ${bin} INPUT[1] ACCEPT ${port}/${proto}"
  else
    echo "[bootstrap] Rule already present: ${bin} INPUT ACCEPT ${port}/${proto}"
  fi
}

# Insert at position 1 so rules sit ABOVE Oracle Cloud's default `REJECT --reject-with icmp-host-prohibited`
for spec in "tcp:80" "tcp:443" "udp:443"; do
  proto="${spec%%:*}"
  port="${spec##*:}"
  ensure_input_rule iptables "${proto}" "${port}"
  ensure_input_rule ip6tables "${proto}" "${port}"
done

# Persist firewall rules across reboots
netfilter-persistent save

echo "[bootstrap] 5/5 Preparing ${DEPLOY_DIR} & installing 03:15 VN encrypted backup cron..."
mkdir -p "${DEPLOY_DIR}/infra/caddy" "${DEPLOY_DIR}/scripts"
if [[ -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]]; then
  chown -R "${SUDO_USER}:${SUDO_USER}" "${DEPLOY_DIR}"
fi

cat <<EOF > "${CRON_FILE}"
# Tanage Layer 8 — Daily 03:15 Vietnam Time AES-256-GCM PostgreSQL (+ Local Object Storage) Backup
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
CRON_TZ=Asia/Ho_Chi_Minh

15 3 * * * root docker compose --env-file ${ENV_FILE} -f ${COMPOSE_FILE} exec -T tanage-worker node --enable-source-maps dist-server/backup-postgres.mjs >> /var/log/tanage-backup.log 2>&1
EOF
chmod 644 "${CRON_FILE}"

echo ""
echo "============================================================================"
echo "[bootstrap] Oracle Cloud Always Free VPS setup COMPLETE!"
echo "  - Timezone     : $(timedatectl show --property=Timezone --value 2>/dev/null || cat /etc/timezone)"
echo "  - Docker       : $(docker --version)"
echo "  - Compose      : $(docker compose version)"
echo "  - Firewall     : 80/tcp, 443/tcp, 443/udp inserted at INPUT[1] & saved"
echo "  - Deploy dir   : ${DEPLOY_DIR}"
echo "  - Backup cron  : ${CRON_FILE} (03:15 Asia/Ho_Chi_Minh)"
echo ""
echo "Next steps:"
echo "  1. Open Ingress ports 80/tcp, 443/tcp, 443/udp in Oracle Cloud VCN Security List."
echo "  2. Copy .env.production.example -> ${ENV_FILE} (chmod 600) and fill secrets."
echo "  3. Push to main (with GitHub Actions VPS_SSH_* secrets) to auto-deploy!"
echo "============================================================================"
