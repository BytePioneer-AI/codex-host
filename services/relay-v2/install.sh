#!/usr/bin/env bash
set -euo pipefail

REPO="BytePioneer-AI/codex-host"
BIN_NAME="codexhost-relay-v2"
BIN_DIR="/usr/local/bin"
BIN_PATH="${BIN_DIR}/${BIN_NAME}"
SERVICE_NAME="codexhost-relay-v2"
SERVICE_USER="codexhost-relay-v2"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"

DOMAIN=""
PORT=""
PUBLIC_URL=""
VERSION="latest"
DATA_DIR="/var/lib/codexhost-relay-v2"
TMP_BIN=""

usage() {
  cat <<'EOF'
CodexHost Relay v2 Linux Installer

Usage:
  curl -fsSL https://raw.githubusercontent.com/BytePioneer-AI/codex-host/main/services/relay-v2/install.sh | sudo bash
  curl -fsSL https://raw.githubusercontent.com/BytePioneer-AI/codex-host/main/services/relay-v2/install.sh | sudo bash -s -- [options]

Options:
  --domain <host>       Run in reverse-proxy mode (127.0.0.1:<port>, https://<host>)
  --port <port>         Listen port (default: 18443 for bare-IP mode, 8080 for --domain mode)
  --public-url <url>    Override the public URL in the printed relay address
  --version <tag>       Release version tag to install (default: latest)
  --data-dir <dir>      Persistent data directory (default: /var/lib/codexhost-relay-v2)
  -h, --help            Show this help message
EOF
}

log() {
  printf '[codexhost-relay-v2] %s\n' "$*"
}

warn() {
  printf '[codexhost-relay-v2] WARN: %s\n' "$*" >&2
}

die() {
  printf '[codexhost-relay-v2] ERROR: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  if [[ -n "${TMP_BIN}" && -f "${TMP_BIN}" ]]; then
    rm -f "${TMP_BIN}"
  fi
}
trap cleanup EXIT

require_arg() {
  local flag="$1"
  local value="${2:-}"
  if [[ -z "${value}" || "${value}" == -* ]]; then
    die "Missing value for ${flag}"
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)
      require_arg "$1" "${2:-}"
      DOMAIN="$2"
      shift 2
      ;;
    --domain=*)
      DOMAIN="${1#*=}"
      shift
      ;;
    --port)
      require_arg "$1" "${2:-}"
      PORT="$2"
      shift 2
      ;;
    --port=*)
      PORT="${1#*=}"
      shift
      ;;
    --public-url)
      require_arg "$1" "${2:-}"
      PUBLIC_URL="$2"
      shift 2
      ;;
    --public-url=*)
      PUBLIC_URL="${1#*=}"
      shift
      ;;
    --version)
      require_arg "$1" "${2:-}"
      VERSION="$2"
      shift 2
      ;;
    --version=*)
      VERSION="${1#*=}"
      shift
      ;;
    --data-dir)
      require_arg "$1" "${2:-}"
      DATA_DIR="$2"
      shift 2
      ;;
    --data-dir=*)
      DATA_DIR="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

# Normalize optional inputs
if [[ -n "${DOMAIN}" ]]; then
  DOMAIN="${DOMAIN#https://}"
  DOMAIN="${DOMAIN#http://}"
  DOMAIN="${DOMAIN%/}"
  if [[ -z "${DOMAIN}" || "${DOMAIN}" == */* ]]; then
    die "Invalid --domain value: ${DOMAIN}"
  fi
fi

if [[ -n "${PUBLIC_URL}" ]]; then
  PUBLIC_URL="${PUBLIC_URL%/}"
fi

if [[ -z "${DATA_DIR}" ]]; then
  die "--data-dir cannot be empty"
fi

# Platform & dependency checks
OS="$(uname -s)"
if [[ "${OS}" != "Linux" ]]; then
  die "Unsupported OS: ${OS}. This installer only supports Linux."
fi

RAW_ARCH="$(uname -m)"
case "${RAW_ARCH}" in
  x86_64|amd64)
    ARCH="amd64"
    ;;
  aarch64|arm64)
    ARCH="arm64"
    ;;
  *)
    die "Unsupported CPU architecture: ${RAW_ARCH} (supported: amd64, arm64)"
    ;;
esac

if ! command -v curl >/dev/null 2>&1; then
  die "curl is required. Install curl and retry."
fi

if [[ "$(id -u)" -ne 0 ]]; then
  die "Please run as root (e.g. pipe into 'sudo bash')."
fi

# Determine mode, listen address, and public URL
if [[ -n "${DOMAIN}" ]]; then
  MODE="domain"
  PORT="${PORT:-8080}"
  LISTEN_ADDR="127.0.0.1:${PORT}"
  TLS_SELF_SIGNED=0
  if [[ -z "${PUBLIC_URL}" ]]; then
    PUBLIC_URL="https://${DOMAIN}"
  fi
  PUBLIC_IP_DETECTED=1
else
  MODE="bare-ip"
  PORT="${PORT:-18443}"
  LISTEN_ADDR=":${PORT}"
  TLS_SELF_SIGNED=1
  PUBLIC_IP_DETECTED=1
  if [[ -z "${PUBLIC_URL}" ]]; then
    DETECTED_IP=""
    for endpoint in "https://api.ipify.org" "https://ifconfig.me"; do
      CANDIDATE="$(curl -4 -fsSL --max-time 3 "${endpoint}" 2>/dev/null | tr -d '[:space:]' || true)"
      if [[ "${CANDIDATE}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
        DETECTED_IP="${CANDIDATE}"
        break
      fi
    done
    if [[ -n "${DETECTED_IP}" ]]; then
      PUBLIC_URL="https://${DETECTED_IP}:${PORT}"
    else
      PUBLIC_URL="https://<your-server-ip>:${PORT}"
      PUBLIC_IP_DETECTED=0
      warn "Could not auto-detect public IPv4 address; using placeholder <your-server-ip>."
    fi
  fi
fi

if ! [[ "${PORT}" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  die "Invalid --port value: ${PORT} (must be 1–65535)"
fi

# Build download URL
ASSET_NAME="${BIN_NAME}-linux-${ARCH}"
if [[ "${VERSION}" == "latest" ]]; then
  DOWNLOAD_URL="https://github.com/${REPO}/releases/latest/download/${ASSET_NAME}"
else
  RELEASE_TAG="v${VERSION#v}"
  DOWNLOAD_URL="https://github.com/${REPO}/releases/download/${RELEASE_TAG}/${ASSET_NAME}"
fi

# Download and atomically install binary
mkdir -p "${BIN_DIR}"
TMP_BIN="$(mktemp "${BIN_DIR}/.${BIN_NAME}.tmp.XXXXXX")"
log "Downloading ${ASSET_NAME} (${VERSION})..."
if ! curl -fsSL --retry 3 --retry-delay 1 "${DOWNLOAD_URL}" -o "${TMP_BIN}"; then
  die "Failed to download ${DOWNLOAD_URL}"
fi
if [[ ! -s "${TMP_BIN}" ]]; then
  die "Downloaded binary is empty: ${DOWNLOAD_URL}"
fi
chmod 0755 "${TMP_BIN}"
mv -f "${TMP_BIN}" "${BIN_PATH}"
TMP_BIN=""
log "Installed ${BIN_PATH}"

# Assemble serve and link arguments
SERVE_ARGS=(
  --listen "${LISTEN_ADDR}"
  --data-dir "${DATA_DIR}"
)
LINK_ARGS=(
  --data-dir "${DATA_DIR}"
  --listen "${LISTEN_ADDR}"
  --public-url "${PUBLIC_URL}"
)

if (( TLS_SELF_SIGNED == 1 )); then
  SERVE_ARGS+=(--tls-self-signed)
  LINK_ARGS+=(--tls-self-signed)
fi

if (( PUBLIC_IP_DETECTED == 1 )); then
  SERVE_ARGS+=(--public-url "${PUBLIC_URL}")
fi

ensure_service_user() {
  if id -u "${SERVICE_USER}" >/dev/null 2>&1; then
    return 0
  fi
  local nologin_shell="/bin/false"
  if [[ -x /usr/sbin/nologin ]]; then
    nologin_shell="/usr/sbin/nologin"
  elif [[ -x /sbin/nologin ]]; then
    nologin_shell="/sbin/nologin"
  fi

  if command -v useradd >/dev/null 2>&1; then
    useradd --system --no-create-home --home-dir "${DATA_DIR}" --shell "${nologin_shell}" "${SERVICE_USER}"
  elif command -v adduser >/dev/null 2>&1; then
    adduser --system --no-create-home --home "${DATA_DIR}" --shell "${nologin_shell}" --group "${SERVICE_USER}" 2>/dev/null \
      || adduser -S -D -H -h "${DATA_DIR}" -s "${nologin_shell}" "${SERVICE_USER}"
  else
    die "Neither useradd nor adduser is available to create system user ${SERVICE_USER}."
  fi
}

format_exec_start() {
  local out="${BIN_PATH}"
  local arg
  for arg in "${SERVE_ARGS[@]}"; do
    out+=" ${arg}"
  done
  printf '%s' "${out}"
}

HAS_SYSTEMD=0
if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
  HAS_SYSTEMD=1
fi

mkdir -p "${DATA_DIR}"
chmod 0700 "${DATA_DIR}"

# Generate or load existing access key / self-signed cert before starting service
PAIRING_LINK="$("${BIN_PATH}" link "${LINK_ARGS[@]}")"

if (( HAS_SYSTEMD == 1 )); then
  ensure_service_user
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "${DATA_DIR}"
  chmod 0700 "${DATA_DIR}"

  CAP_LINE=""
  if (( PORT < 1024 )); then
    CAP_LINE=$'\nAmbientCapabilities=CAP_NET_BIND_SERVICE'
  fi

  EXEC_START="$(format_exec_start)"
  cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=CodexHost Relay v2
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
ExecStart=${EXEC_START}
Restart=always
RestartSec=2
LimitNOFILE=65536${CAP_LINE}

[Install]
WantedBy=multi-user.target
EOF

  log "Configuring systemd service (${SERVICE_NAME})..."
  systemctl daemon-reload
  if systemctl is-active --quiet "${SERVICE_NAME}"; then
    systemctl enable "${SERVICE_NAME}" >/dev/null 2>&1 || true
    systemctl restart "${SERVICE_NAME}"
  else
    systemctl enable --now "${SERVICE_NAME}"
  fi

  SERVICE_ACTIVE=0
  for _ in 1 2 3 4; do
    if systemctl is-active --quiet "${SERVICE_NAME}"; then
      SERVICE_ACTIVE=1
      break
    fi
    sleep 0.5
  done

  if (( SERVICE_ACTIVE == 0 )); then
    warn "Service ${SERVICE_NAME} did not report active yet. Check logs with: journalctl -u ${SERVICE_NAME} -n 30 --no-pager"
  fi
else
  warn "systemd is not active on this host (e.g. container or WSL). Skipping service installation."
fi

printf '\n'
printf '============================================================\n'
printf 'CodexHost Relay v2 is ready!\n'
printf '============================================================\n'
printf '\n'
printf 'Relay address (paste into CodexHost -> Settings -> Remote Access):\n\n'
printf '  %s\n\n' "${PAIRING_LINK}"

if (( PUBLIC_IP_DETECTED == 0 )); then
  printf 'NOTE: Replace <your-server-ip> above with your server public IPv4 address.\n\n'
fi

if [[ "${MODE}" == "bare-ip" ]]; then
  printf 'Firewall / Cloud Security Group:\n'
  printf '  Open inbound TCP port %s\n\n' "${PORT}"
else
  printf 'Reverse Proxy Setup:\n'
  printf '  Forward %s (including WebSocket upgrades) -> http://127.0.0.1:%s\n' "${PUBLIC_URL}" "${PORT}"
  printf '  Ensure inbound TCP port 443 is open in your firewall / security group.\n\n'
fi

if (( HAS_SYSTEMD == 1 )); then
  printf 'Service Management:\n'
  printf '  Status:  systemctl status %s\n' "${SERVICE_NAME}"
  printf '  Logs:    journalctl -u %s -f\n' "${SERVICE_NAME}"
else
  printf 'Start Manually (no systemd detected):\n'
  printf '  %s\n' "$(format_exec_start)"
fi
printf '============================================================\n'
