#!/usr/bin/env bash
set -euo pipefail

REPO="BytePioneer-AI/codex-host"
R2_BASE_URL="https://dl.chost.dev/relay-v2"
CNB_BASE_URL="https://cnb.cool/${REPO}/-/releases"
GITHUB_BASE_URL="https://github.com/${REPO}/releases"
BIN_NAME="codexhost-relay-v2"
BIN_DIR="/usr/local/bin"
BIN_PATH="${BIN_DIR}/${BIN_NAME}"
SERVICE_NAME="codexhost-relay-v2"
SERVICE_USER="codexhost-relay-v2"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
UPDATER_SERVICE_NAME="${SERVICE_NAME}-updater"
UPDATER_SERVICE_FILE="/etc/systemd/system/${UPDATER_SERVICE_NAME}.service"
UPDATER_TIMER_FILE="/etc/systemd/system/${UPDATER_SERVICE_NAME}.timer"
SYSTEMD_DIR="/run/systemd/system"
DOCKERENV_FILE="/.dockerenv"
CONTAINERENV_FILE="/.containerenv"
CGROUP_FILE="/proc/1/cgroup"

DOMAIN=""
PROXY_TARGET=""
PORT=""
PUBLIC_URL=""
VERSION="latest"
DATA_DIR="/var/lib/codexhost-relay-v2"
ACME_EMAIL=""
AUTO_UPDATE=1
AUTO_UPDATE_ACTIVE=0
UPGRADE=0
UNINSTALL=0
TMP_BIN=""
WORK_DIR=""

C_RESET=""
C_BOLD=""
C_DIM=""
C_GREEN=""
C_YELLOW=""
C_RED=""
C_CYAN=""

MODE=""
LISTEN_ADDR=""
TLS_SELF_SIGNED=0
PUBLIC_IP_DETECTED=1
ASSET_NAME=""
RESOLVED_VERSION=""
RELEASE_TAG=""
MANIFEST_SOURCE=""
PRIMARY_SOURCE=""
PRIMARY_URL=""
FALLBACK_SOURCE=""
FALLBACK_URL=""
DOWNLOAD_SOURCES=()
DOWNLOAD_URLS=()
DOWNLOAD_SOURCE=""
HEALTH_OK=0
LIVE_VERSION=""
HEALTH_DETAIL=""

usage() {
  cat <<'EOF'
CodexHost Relay v2 Linux Installer

Usage:
  curl -fsSL https://app.chost.dev/install.sh | sudo bash
  curl -fsSL https://app.chost.dev/install.sh | sudo bash -s -- [options]

  # GitHub Raw fallback:
  curl -fsSL https://raw.githubusercontent.com/BytePioneer-AI/codex-host/main/services/relay-v2/install.sh | sudo bash -s -- [options]

Modes:
  (default)               Pure IP mode with self-signed TLS on :18443
  --domain <hostname>     Direct domain mode with automatic Let's Encrypt HTTPS (:443 + HTTP-01 :80)
  --proxy <url-or-host>   Reverse-proxy mode on 127.0.0.1:8080 (behind Nginx / Caddy / Cloudflare)

Options:
  --port <port>           Listen port (default: 18443 bare-IP, 443 --domain, 8080 --proxy)
  --public-url <url>      Override the public URL in the printed relay address
  --acme-email <email>    Optional ACME contact email (used with --domain)
  --version <tag>         Release version tag to install (default: latest)
  --data-dir <dir>        Persistent data directory (default: /var/lib/codexhost-relay-v2)
  --no-auto-update        Disable the daily systemd auto-update timer (enabled by default)
  --upgrade               Upgrade the binary while preserving the existing systemd service config
  --uninstall             Stop service and remove binary, unit files, data directory, and user
  -h, --help              Show this help message
EOF
}

init_colors() {
  if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
    C_RESET=$'\033[0m'
    C_BOLD=$'\033[1m'
    C_DIM=$'\033[2m'
    C_GREEN=$'\033[32m'
    C_YELLOW=$'\033[33m'
    C_RED=$'\033[31m'
    C_CYAN=$'\033[36m'
  else
    C_RESET=""
    C_BOLD=""
    C_DIM=""
    C_GREEN=""
    C_YELLOW=""
    C_RED=""
    C_CYAN=""
  fi
}

is_systemd_active() {
  command -v systemctl >/dev/null 2>&1 && [[ -d "${SYSTEMD_DIR}" ]]
}

is_container_env() {
  if [[ -n "${container:-}" || -f "${DOCKERENV_FILE}" || -f "${CONTAINERENV_FILE}" ]]; then
    return 0
  fi
  if [[ -r "${CGROUP_FILE}" ]] && grep -qiE '(docker|kubepods|containerd|podman|lxc)' "${CGROUP_FILE}" 2>/dev/null; then
    return 0
  fi
  return 1
}

warn() {
  printf '! %s\n' "$*" >&2
}

die() {
  printf '✗ Error: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  if [[ -n "${TMP_BIN}" && -f "${TMP_BIN}" ]]; then
    rm -f "${TMP_BIN}"
  fi
  if [[ -n "${WORK_DIR}" && -d "${WORK_DIR}" ]]; then
    rm -rf "${WORK_DIR}"
  fi
}

require_arg() {
  local flag="$1"
  local value="${2:-}"
  if [[ -z "${value}" || "${value}" == -* ]]; then
    die "Missing value for ${flag}"
  fi
}

is_valid_semver() {
  local v="${1#v}"
  [[ "${v}" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.-]+)?$ ]]
}

is_valid_sha256() {
  [[ "$1" =~ ^[0-9a-fA-F]{64}$ ]]
}

# Compare two semver strings (without leading v). Returns 0 if $1 >= $2, else 1.
semver_gte() {
  local a="${1#v}"
  local b="${2#v}"
  local a_core="${a%%-*}"
  local b_core="${b%%-*}"
  local a_pre="" b_pre=""
  [[ "${a}" == *-* ]] && a_pre="${a#*-}"
  [[ "${b}" == *-* ]] && b_pre="${b#*-}"

  local a1 a2 a3 b1 b2 b3
  IFS='.' read -r a1 a2 a3 <<< "${a_core}"
  IFS='.' read -r b1 b2 b3 <<< "${b_core}"

  if (( 10#${a1:-0} != 10#${b1:-0} )); then
    (( 10#${a1:-0} > 10#${b1:-0} ))
    return $?
  fi
  if (( 10#${a2:-0} != 10#${b2:-0} )); then
    (( 10#${a2:-0} > 10#${b2:-0} ))
    return $?
  fi
  if (( 10#${a3:-0} != 10#${b3:-0} )); then
    (( 10#${a3:-0} > 10#${b3:-0} ))
    return $?
  fi
  if [[ -z "${a_pre}" && -n "${b_pre}" ]]; then
    return 0
  fi
  if [[ -n "${a_pre}" && -z "${b_pre}" ]]; then
    return 1
  fi
  [[ ! "${a_pre}" < "${b_pre}" ]]
}

extract_manifest_version() {
  local file="$1"
  local ver=""
  if [[ ! -f "${file}" ]]; then
    return 1
  fi
  ver="$(grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' "${file}" 2>/dev/null \
    | head -n 1 \
    | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' || true)"
  if [[ -z "${ver}" ]]; then
    ver="$(grep -oE '"tagName"[[:space:]]*:[[:space:]]*"[^"]+"' "${file}" 2>/dev/null \
      | head -n 1 \
      | sed -E 's/.*"tagName"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' || true)"
  fi
  ver="${ver#v}"
  if is_valid_semver "${ver}"; then
    printf '%s\n' "${ver}"
    return 0
  fi
  return 1
}

extract_info_version() {
  local body="$1"
  local ver=""
  ver="$(printf '%s' "${body}" \
    | grep -oE '"version"[[:space:]]*:[[:space:]]*"[^"]+"' 2>/dev/null \
    | head -n 1 \
    | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' || true)"
  ver="${ver#v}"
  if [[ -n "${ver}" ]]; then
    printf '%s\n' "${ver}"
    return 0
  fi
  return 1
}

extract_manifest_asset_sha256() {
  local file="$1"
  local asset_name="$2"
  if [[ ! -f "${file}" ]]; then
    return 1
  fi
  local sha
  sha="$(awk -v target_name="${asset_name}" '
    BEGIN {
      in_str = 0; esc = 0; str_buf = ""; capture = 0
      depth = 0; arr_depth = 0
      expect_key = 0; expect_val = 0; cur_key = ""
      in_assets = 0
      a_expect_key = 0; a_expect_val = 0; a_key = ""
      obj_name = ""; obj_sha = ""
    }
    {
      line = $0
      n = length(line)
      for (i = 1; i <= n; i++) {
        c = substr(line, i, 1)
        if (in_str) {
          if (esc) {
            if (capture) str_buf = str_buf c
            esc = 0
          } else if (c == "\\") {
            esc = 1
          } else if (c == "\"") {
            in_str = 0
            if (depth == 1 && arr_depth == 0) {
              if (expect_key) {
                cur_key = str_buf
                expect_key = 0
              } else if (expect_val) {
                expect_val = 0
              }
            } else if (in_assets && depth == 2 && arr_depth == 1) {
              if (a_expect_key) {
                a_key = str_buf
                a_expect_key = 0
              } else if (a_expect_val) {
                if (a_key == "name") obj_name = str_buf
                else if (a_key == "sha256") obj_sha = str_buf
                a_expect_val = 0
              }
            }
            str_buf = ""
            capture = 0
          } else {
            if (capture) str_buf = str_buf c
          }
          continue
        }

        if (c == " " || c == "\t" || c == "\r") continue

        if (c == "\"") {
          in_str = 1; esc = 0; str_buf = ""
          capture = (depth == 1 && arr_depth == 0 && expect_key) || \
                    (in_assets && depth == 2 && arr_depth == 1 && \
                     (a_expect_key || (a_expect_val && (a_key == "name" || a_key == "sha256"))))
        } else if (c == "{") {
          if (depth == 1 && arr_depth == 0 && expect_val) expect_val = 0
          else if (in_assets && depth == 2 && arr_depth == 1 && a_expect_val) a_expect_val = 0
          depth++
          if (depth == 1 && arr_depth == 0) {
            expect_key = 1; expect_val = 0; cur_key = ""
          } else if (in_assets && depth == 2 && arr_depth == 1) {
            a_expect_key = 1; a_expect_val = 0; a_key = ""
            obj_name = ""; obj_sha = ""
          }
        } else if (c == "}") {
          if (in_assets && depth == 2 && arr_depth == 1) {
            if (obj_name == target_name && obj_sha != "") {
              print tolower(obj_sha)
              exit 0
            }
            obj_name = ""; obj_sha = ""
            a_expect_key = 0; a_expect_val = 0; a_key = ""
          }
          if (depth > 0) depth--
          if (depth == 1 && arr_depth == 0) expect_val = 0
          else if (in_assets && depth == 2 && arr_depth == 1) a_expect_val = 0
        } else if (c == "[") {
          if (depth == 1 && arr_depth == 0 && expect_val) {
            if (cur_key == "assets") in_assets = 1
            expect_val = 0
          } else if (in_assets && depth == 2 && arr_depth == 1 && a_expect_val) {
            a_expect_val = 0
          }
          arr_depth++
        } else if (c == "]") {
          if (in_assets && depth == 1 && arr_depth == 1) in_assets = 0
          if (arr_depth > 0) arr_depth--
          if (depth == 1 && arr_depth == 0) expect_val = 0
          else if (in_assets && depth == 2 && arr_depth == 1) a_expect_val = 0
        } else if (depth == 1 && arr_depth == 0) {
          if (c == ":") expect_val = 1
          else if (c == ",") { expect_key = 1; expect_val = 0; cur_key = "" }
          else if (expect_val) expect_val = 0
        } else if (in_assets && depth == 2 && arr_depth == 1) {
          if (c == ":") a_expect_val = 1
          else if (c == ",") { a_expect_key = 1; a_expect_val = 0; a_key = "" }
          else if (a_expect_val) a_expect_val = 0
        }
      }
    }
  ' "${file}" 2>/dev/null || true)"
  if is_valid_sha256 "${sha}"; then
    printf '%s\n' "${sha}" | tr '[:upper:]' '[:lower:]'
    return 0
  fi
  return 1
}

compute_file_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print tolower($1)}'
    return 0
  fi
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print tolower($1)}'
    return 0
  fi
  return 1
}

stop_bg_pid() {
  local pid="${1:-}"
  if [[ -n "${pid}" ]]; then
    kill "${pid}" 2>/dev/null || true
    wait "${pid}" 2>/dev/null || true
  fi
}

# Race R2, CNB, and GitHub release manifests in parallel.
# When resolving latest, waits up to 1s after the first winner so mirrors can
# converge to the highest semver (avoiding stale mirror lag).
race_manifest_fetch() {
  local r2_url="$1"
  local cnb_url="$2"
  local gh_url="$3"
  local dest_manifest="$4"
  local race_dir="${WORK_DIR}/manifest-race"
  rm -rf "${race_dir}"
  mkdir -p "${race_dir}"

  local keys=("r2" "cnb" "github")
  local labels=("R2" "CNB" "GitHub")
  local urls=("${r2_url}" "${cnb_url}" "${gh_url}")
  local pids=()
  local idx

  for idx in 0 1 2; do
    local k="${keys[$idx]}"
    local u="${urls[$idx]}"
    (
      if curl -fsSL --proto '=https' --proto-redir '=https' --max-redirs 5 \
        --connect-timeout 5 --max-time 12 "${u}" -o "${race_dir}/${k}.json" 2>/dev/null; then
        local v
        if v="$(extract_manifest_version "${race_dir}/${k}.json")"; then
          printf '%s\n' "${v}" > "${race_dir}/${k}.ok"
          exit 0
        fi
      fi
      : > "${race_dir}/${k}.fail"
    ) &
    pids+=($!)
  done

  local first_winner=""
  local freshness_ticks=0
  local max_ticks=130 # ~13s hard ceiling
  local tick=0

  while (( tick < max_ticks )); do
    local all_done=1
    for idx in 0 1 2; do
      local k="${keys[$idx]}"
      if [[ ! -f "${race_dir}/${k}.ok" && ! -f "${race_dir}/${k}.fail" ]]; then
        all_done=0
      fi
      if [[ -z "${first_winner}" && -f "${race_dir}/${k}.ok" ]]; then
        first_winner="${labels[$idx]}"
      fi
    done

    if (( all_done == 1 )); then
      break
    fi

    if [[ -n "${first_winner}" ]]; then
      freshness_ticks=$(( freshness_ticks + 1 ))
      if (( freshness_ticks >= 10 )); then
        break
      fi
    fi

    sleep 0.1
    tick=$(( tick + 1 ))
  done

  for idx in 0 1 2; do
    stop_bg_pid "${pids[$idx]}"
  done

  local best_idx=-1
  local best_ver=""
  for idx in 0 1 2; do
    local k="${keys[$idx]}"
    if [[ ! -f "${race_dir}/${k}.ok" ]]; then
      continue
    fi
    local v
    v="$(cat "${race_dir}/${k}.ok")"
    if (( best_idx < 0 )); then
      best_idx="${idx}"
      best_ver="${v}"
    elif semver_gte "${v}" "${best_ver}" && [[ "${v}" != "${best_ver}" ]]; then
      best_idx="${idx}"
      best_ver="${v}"
    elif [[ "${v}" == "${best_ver}" && "${labels[$idx]}" == "${first_winner}" ]]; then
      best_idx="${idx}"
    fi
  done

  if (( best_idx >= 0 )); then
    cp "${race_dir}/${keys[$best_idx]}.json" "${dest_manifest}"
    RESOLVED_VERSION="${best_ver}"
    MANIFEST_SOURCE="${labels[$best_idx]}"
    return 0
  fi

  return 1
}

resolve_release_metadata() {
  local manifest_file="${WORK_DIR}/release-manifest.json"
  RESOLVED_VERSION=""
  RELEASE_TAG=""
  MANIFEST_SOURCE=""

  if [[ "${VERSION}" == "latest" ]]; then
    if ! race_manifest_fetch \
      "${R2_BASE_URL}/latest.json" \
      "${CNB_BASE_URL}/latest/download/release-manifest.json" \
      "${GITHUB_BASE_URL}/latest/download/release-manifest.json" \
      "${manifest_file}"; then
      die "Could not resolve the latest release from R2, CNB, or GitHub. Check network connectivity or pass --version <tag>."
    fi
    RELEASE_TAG="v${RESOLVED_VERSION}"
    return 0
  fi

  local requested="${VERSION#v}"
  if ! is_valid_semver "${requested}"; then
    die "Invalid --version value: ${VERSION} (expected semver like v0.52.0)"
  fi
  RESOLVED_VERSION="${requested}"
  RELEASE_TAG="v${requested}"

  # Best-effort manifest fetch for SHA-256 verification on pinned versions.
  race_manifest_fetch \
    "${R2_BASE_URL}/${RELEASE_TAG}/relay-v2-manifest.json" \
    "${CNB_BASE_URL}/download/${RELEASE_TAG}/release-manifest.json" \
    "${GITHUB_BASE_URL}/download/${RELEASE_TAG}/release-manifest.json" \
    "${manifest_file}" || true
  RESOLVED_VERSION="${requested}"
  RELEASE_TAG="v${requested}"
  return 0
}

# Race Range: bytes=0-0 probes against R2, CNB, and GitHub for the resolved versioned tag.
race_binary_mirrors() {
  local tag="$1"
  local asset="$2"
  local keys=("r2" "cnb" "github")
  local labels=("R2" "CNB" "GitHub")
  local urls=(
    "${R2_BASE_URL}/${tag}/${asset}"
    "${CNB_BASE_URL}/download/${tag}/${asset}"
    "${GITHUB_BASE_URL}/download/${tag}/${asset}"
  )
  local probe_dir="${WORK_DIR}/probe-race"
  rm -rf "${probe_dir}"
  mkdir -p "${probe_dir}"

  local pids=()
  local idx
  for idx in 0 1 2; do
    local k="${keys[$idx]}"
    local u="${urls[$idx]}"
    (
      if curl -fsSL --proto '=https' --proto-redir '=https' --max-redirs 5 \
        -r 0-0 --connect-timeout 4 --max-time 8 "${u}" -o /dev/null 2>/dev/null; then
        : > "${probe_dir}/${k}.ok"
      else
        : > "${probe_dir}/${k}.fail"
      fi
    ) &
    pids+=($!)
  done

  local winner_idx=-1
  local tick=0
  while (( tick < 90 )); do
    local all_failed=1
    for idx in 0 1 2; do
      local k="${keys[$idx]}"
      if [[ -f "${probe_dir}/${k}.ok" ]]; then
        winner_idx="${idx}"
        break
      fi
      if [[ ! -f "${probe_dir}/${k}.fail" ]]; then
        all_failed=0
      fi
    done
    if (( winner_idx >= 0 || all_failed == 1 )); then
      break
    fi
    sleep 0.1
    tick=$(( tick + 1 ))
  done

  for idx in 0 1 2; do
    stop_bg_pid "${pids[$idx]}"
  done

  if (( winner_idx < 0 )); then
    case "${MANIFEST_SOURCE}" in
      R2) winner_idx=0 ;;
      CNB) winner_idx=1 ;;
      *) winner_idx=2 ;;
    esac
  fi

  DOWNLOAD_SOURCES=("${labels[$winner_idx]}")
  DOWNLOAD_URLS=("${urls[$winner_idx]}")
  for idx in 0 1 2; do
    if (( idx != winner_idx )); then
      DOWNLOAD_SOURCES+=("${labels[$idx]}")
      DOWNLOAD_URLS+=("${urls[$idx]}")
    fi
  done

  PRIMARY_SOURCE="${DOWNLOAD_SOURCES[0]}"
  PRIMARY_URL="${DOWNLOAD_URLS[0]}"
  FALLBACK_SOURCE="${DOWNLOAD_SOURCES[1]}"
  FALLBACK_URL="${DOWNLOAD_URLS[1]}"
}

verify_downloaded_file() {
  local file="$1"
  local expected_sha="$2"
  if [[ ! -s "${file}" ]]; then
    return 1
  fi
  if [[ -n "${expected_sha}" ]]; then
    local actual_sha=""
    if actual_sha="$(compute_file_sha256 "${file}")"; then
      if [[ "${actual_sha}" != "${expected_sha}" ]]; then
        return 1
      fi
    fi
  fi
  return 0
}

download_binary_with_fallback() {
  local dest="$1"
  local expected_sha="${2:-}"
  local count="${#DOWNLOAD_SOURCES[@]}"
  if (( count == 0 )); then
    DOWNLOAD_SOURCES=("${PRIMARY_SOURCE}" "${FALLBACK_SOURCE}")
    DOWNLOAD_URLS=("${PRIMARY_URL}" "${FALLBACK_URL}")
    count=2
  fi

  local idx
  for (( idx = 0; idx < count; idx++ )); do
    local src="${DOWNLOAD_SOURCES[$idx]}"
    local url="${DOWNLOAD_URLS[$idx]}"
    if (( idx == 0 )); then
      printf '[1/3] Downloading %s %s (%s)...' "${BIN_NAME}" "${RELEASE_TAG}" "${src}"
    else
      printf '\n      %s unavailable, falling back to %s...' "${DOWNLOAD_SOURCES[$(( idx - 1 ))]}" "${src}"
    fi
    rm -f "${dest}"
    if curl -fsSL --proto '=https' --proto-redir '=https' --max-redirs 5 \
      --connect-timeout 8 --max-time 180 --retry 2 --retry-delay 1 \
      "${url}" -o "${dest}" 2>/dev/null; then
      if verify_downloaded_file "${dest}" "${expected_sha}"; then
        DOWNLOAD_SOURCE="${src}"
        printf ' %s✓%s\n' "${C_GREEN}" "${C_RESET}"
        return 0
      fi
    fi
  done

  printf ' %s✗%s\n' "${C_RED}" "${C_RESET}"
  rm -f "${dest}"
  die "Failed to download ${ASSET_NAME} (${RELEASE_TAG}) from all configured mirrors (${DOWNLOAD_SOURCES[*]})."
}

detect_public_ipv4() {
  local ip_dir="${WORK_DIR}/ip-race"
  rm -rf "${ip_dir}"
  mkdir -p "${ip_dir}"

  local endpoints=(
    "https://4.ipw.cn"
    "https://api.ipify.org"
    "https://ifconfig.me"
    "https://icanhazip.com"
  )
  local pids=()
  local i=0
  local ep
  for ep in "${endpoints[@]}"; do
    (
      local candidate
      candidate="$(curl -4 -fsSL --connect-timeout 2 --max-time 3 "${ep}" 2>/dev/null | tr -d '[:space:]' || true)"
      if [[ "${candidate}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
        printf '%s\n' "${candidate}" > "${ip_dir}/${i}.ok"
      else
        : > "${ip_dir}/${i}.fail"
      fi
    ) &
    pids+=("$!")
    i=$(( i + 1 ))
  done

  local detected=""
  local tick=0
  while (( tick < 35 )); do
    local done_count=0
    for (( j = 0; j < ${#endpoints[@]}; j++ )); do
      if [[ -f "${ip_dir}/${j}.ok" ]]; then
        detected="$(cat "${ip_dir}/${j}.ok")"
        break 2
      fi
      if [[ -f "${ip_dir}/${j}.fail" ]]; then
        done_count=$(( done_count + 1 ))
      fi
    done
    if (( done_count == ${#endpoints[@]} )); then
      break
    fi
    sleep 0.1
    tick=$(( tick + 1 ))
  done

  local pid
  for pid in "${pids[@]}"; do
    stop_bg_pid "${pid}"
  done

  if [[ -n "${detected}" ]]; then
    printf '%s\n' "${detected}"
    return 0
  fi
  return 1
}

normalize_domain() {
  local raw="$1"
  local d
  d="$(printf '%s' "${raw}" | tr '[:upper:]' '[:lower:]')"
  d="${d#https://}"
  d="${d#http://}"
  d="${d%/}"
  if [[ -z "${d}" || "${d}" == */* || "${d}" == *:* || "${d}" == *\** || "${d}" =~ [[:space:]] ]]; then
    return 1
  fi
  if [[ "${d}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
    return 1
  fi
  if [[ "${d}" != *.* || "${d}" == .* || "${d}" == *. || "${d}" == *..* ]]; then
    return 1
  fi
  printf '%s\n' "${d}"
}

normalize_proxy_url() {
  local raw="$1"
  local u="${raw%/}"
  if [[ -z "${u}" || "${u}" =~ [[:space:]] ]]; then
    return 1
  fi
  if [[ "${u}" != http://* && "${u}" != https://* ]]; then
    u="https://${u}"
  fi
  printf '%s\n' "${u}"
}

parse_args() {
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
      --proxy)
        require_arg "$1" "${2:-}"
        PROXY_TARGET="$2"
        shift 2
        ;;
      --proxy=*)
        PROXY_TARGET="${1#*=}"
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
      --acme-email|--email)
        require_arg "$1" "${2:-}"
        ACME_EMAIL="$2"
        shift 2
        ;;
      --acme-email=*|--email=*)
        ACME_EMAIL="${1#*=}"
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
      --no-auto-update)
        AUTO_UPDATE=0
        shift
        ;;
      --upgrade)
        UPGRADE=1
        shift
        ;;
      --uninstall)
        UNINSTALL=1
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

  if (( UPGRADE == 1 && UNINSTALL == 1 )); then
    die "--upgrade and --uninstall cannot be used together"
  fi

  if (( UPGRADE == 1 )); then
    if [[ -n "${DOMAIN}" || -n "${PROXY_TARGET}" || -n "${PORT}" || -n "${PUBLIC_URL}" || -n "${ACME_EMAIL}" || "${DATA_DIR}" != "/var/lib/codexhost-relay-v2" ]]; then
      die "--upgrade preserves the existing service configuration; remove install flags (--domain, --proxy, --port, --public-url, --acme-email, --data-dir)"
    fi
    return 0
  fi

  if [[ -n "${DOMAIN}" && -n "${PROXY_TARGET}" ]]; then
    die "--domain and --proxy cannot be used together"
  fi

  if [[ -n "${DOMAIN}" ]]; then
    if ! DOMAIN="$(normalize_domain "${DOMAIN}")"; then
      die "Invalid --domain value: ${DOMAIN} (expected a domain name like relay.example.com)"
    fi
  fi

  if [[ -n "${PROXY_TARGET}" ]]; then
    if ! PROXY_TARGET="$(normalize_proxy_url "${PROXY_TARGET}")"; then
      die "Invalid --proxy value: ${PROXY_TARGET}"
    fi
  fi

  if [[ -n "${PUBLIC_URL}" ]]; then
    PUBLIC_URL="${PUBLIC_URL%/}"
  fi

  if [[ -z "${DATA_DIR}" ]]; then
    die "--data-dir cannot be empty"
  fi

  if [[ -n "${DOMAIN}" ]]; then
    MODE="domain"
    PORT="${PORT:-443}"
    LISTEN_ADDR=":${PORT}"
    TLS_SELF_SIGNED=0
    if [[ -z "${PUBLIC_URL}" ]]; then
      if [[ "${PORT}" == "443" ]]; then
        PUBLIC_URL="https://${DOMAIN}"
      else
        PUBLIC_URL="https://${DOMAIN}:${PORT}"
      fi
    fi
  elif [[ -n "${PROXY_TARGET}" ]]; then
    MODE="proxy"
    PORT="${PORT:-8080}"
    LISTEN_ADDR="127.0.0.1:${PORT}"
    TLS_SELF_SIGNED=0
    if [[ -z "${PUBLIC_URL}" ]]; then
      PUBLIC_URL="${PROXY_TARGET}"
    fi
  else
    MODE="bare-ip"
    PORT="${PORT:-18443}"
    LISTEN_ADDR=":${PORT}"
    TLS_SELF_SIGNED=1
  fi

  if ! [[ "${PORT}" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
    die "Invalid --port value: ${PORT} (must be 1-65535)"
  fi
}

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

verify_local_health() {
  HEALTH_OK=0
  LIVE_VERSION=""
  HEALTH_DETAIL=""

  local attempt body headers ver
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if [[ "${MODE}" == "proxy" ]]; then
      body="$(curl -fsS --connect-timeout 1 --max-time 2 "http://127.0.0.1:${PORT}/v2/info" 2>/dev/null || true)"
      if [[ -n "${body}" && "${body}" == *'"protocol"'* ]]; then
        LIVE_VERSION="$(extract_info_version "${body}" || true)"
        HEALTH_OK=1
        return 0
      fi
    elif [[ "${MODE}" == "bare-ip" ]]; then
      body="$(curl -kfsS --connect-timeout 1 --max-time 2 "https://127.0.0.1:${PORT}/v2/info" 2>/dev/null || true)"
      if [[ -n "${body}" && "${body}" == *'"protocol"'* ]]; then
        LIVE_VERSION="$(extract_info_version "${body}" || true)"
        HEALTH_OK=1
        return 0
      fi
    elif [[ "${MODE}" == "domain" ]]; then
      body="$(curl -fsS --connect-timeout 1 --max-time 2 \
        --resolve "${DOMAIN}:${PORT}:127.0.0.1" \
        "https://${DOMAIN}:${PORT}/v2/info" 2>/dev/null || true)"
      if [[ -n "${body}" && "${body}" == *'"protocol"'* ]]; then
        LIVE_VERSION="$(extract_info_version "${body}" || true)"
        HEALTH_DETAIL="ACME HTTPS for ${DOMAIN}"
        HEALTH_OK=1
        return 0
      fi
      # Fresh --domain installs issue the Let's Encrypt cert on the first external TLS handshake;
      # verify the relay's HTTP-01 listener is alive and returning our HTTPS redirect.
      headers="$(curl -sSI --connect-timeout 1 --max-time 2 "http://127.0.0.1:80/" 2>/dev/null || true)"
      if [[ "${headers}" == *"301"* && "${headers}" == *"https://${DOMAIN}"* ]]; then
        ver="$("${BIN_PATH}" --version 2>/dev/null | tr -d '[:space:]' || true)"
        LIVE_VERSION="${ver#v}"
        HEALTH_DETAIL="ACME HTTPS for ${DOMAIN}; cert issues on first external visit"
        HEALTH_OK=1
        return 0
      fi
    fi
    sleep 0.5
  done

  return 1
}

uninstall_relay() {
  if [[ -z "${DATA_DIR}" || "${DATA_DIR}" == "/" ]]; then
    die "Refusing to remove unsafe --data-dir: ${DATA_DIR:-<empty>}"
  fi

  local has_systemd=0
  if is_systemd_active; then
    has_systemd=1
    if [[ -f "${UPDATER_TIMER_FILE}" || -f "${UPDATER_SERVICE_FILE}" ]]; then
      systemctl stop "${UPDATER_SERVICE_NAME}.timer" 2>/dev/null || true
      systemctl disable "${UPDATER_SERVICE_NAME}.timer" 2>/dev/null || true
      systemctl stop "${UPDATER_SERVICE_NAME}.service" 2>/dev/null || true
    fi
    local stop_err=""
    if ! stop_err="$(systemctl stop "${SERVICE_NAME}" 2>&1)"; then
      local active_state=""
      local stop_err_lc=""
      active_state="$(systemctl is-active "${SERVICE_NAME}" 2>/dev/null || true)"
      stop_err_lc="$(printf '%s' "${stop_err}" | tr '[:upper:]' '[:lower:]')"
      case "${active_state}" in
        inactive|unknown|failed)
          ;;
        "")
          if [[ "${stop_err_lc}" != *"not loaded"* && "${stop_err_lc}" != *"not found"* && "${stop_err_lc}" != *"does not exist"* ]]; then
            die "Failed to stop ${SERVICE_NAME}: ${stop_err:-unable to confirm service state}"
          fi
          ;;
        *)
          die "Failed to stop ${SERVICE_NAME} (state: ${active_state}): ${stop_err}"
          ;;
      esac
    fi
    systemctl disable "${SERVICE_NAME}" 2>/dev/null || true
  fi

  rm -f "${SERVICE_FILE}" "${UPDATER_SERVICE_FILE}" "${UPDATER_TIMER_FILE}" "${BIN_PATH}" "${BIN_PATH}.bak" "${BIN_PATH}.update.lock"
  rm -rf "${DATA_DIR}"

  if (( has_systemd == 1 )); then
    systemctl daemon-reload 2>/dev/null || true
  fi

  if id -u "${SERVICE_USER}" >/dev/null 2>&1; then
    if command -v userdel >/dev/null 2>&1; then
      userdel "${SERVICE_USER}" 2>/dev/null || true
    elif command -v deluser >/dev/null 2>&1; then
      deluser "${SERVICE_USER}" 2>/dev/null || true
    fi
  fi

  printf '%s✓%s Uninstalled %s\n' "${C_GREEN}" "${C_RESET}" "${SERVICE_NAME}"
}

print_summary() {
  local has_systemd="$1"
  local pairing_link="$2"
  local display_ver="${LIVE_VERSION:-${RESOLVED_VERSION}}"
  display_ver="v${display_ver#v}"

  printf '\n'
  if (( has_systemd == 1 && HEALTH_OK == 0 )); then
    printf '%s✗%s %sRelay v2 failed health check on %s%s\n\n' "${C_RED}" "${C_RESET}" "${C_BOLD}" "${LISTEN_ADDR}" "${C_RESET}"
    printf '  Status: systemctl status %s --no-pager\n' "${SERVICE_NAME}"
    printf '  Logs:   journalctl -u %s -n 30 --no-pager\n' "${SERVICE_NAME}"
    return 1
  fi

  if (( has_systemd == 1 )); then
    if [[ -n "${HEALTH_DETAIL}" ]]; then
      printf '%s✓%s %sRelay v2 %s is running on %s%s %s(%s)%s\n' \
        "${C_GREEN}" "${C_RESET}" "${C_BOLD}" "${display_ver}" "${LISTEN_ADDR}" "${C_RESET}" \
        "${C_DIM}" "${HEALTH_DETAIL}" "${C_RESET}"
    else
      printf '%s✓%s %sRelay v2 %s is running on %s%s\n' \
        "${C_GREEN}" "${C_RESET}" "${C_BOLD}" "${display_ver}" "${LISTEN_ADDR}" "${C_RESET}"
    fi
  else
    printf '%s✓%s %sRelay v2 %s installed%s\n' "${C_GREEN}" "${C_RESET}" "${C_BOLD}" "${display_ver}" "${C_RESET}"
  fi

  printf '\n'
  if [[ "${MODE}" == "bare-ip" ]]; then
    printf '  %s1.%s Open inbound TCP port %s%s%s in your cloud firewall / security group\n' \
      "${C_YELLOW}" "${C_RESET}" "${C_BOLD}" "${PORT}" "${C_RESET}"
    if (( PUBLIC_IP_DETECTED == 0 )); then
      printf '     %s(replace <your-server-ip> below with your server IP)%s\n' "${C_DIM}" "${C_RESET}"
    fi
  elif [[ "${MODE}" == "domain" ]]; then
    printf '  %s1.%s Point DNS for %s%s%s here and open inbound TCP ports %s80 & %s%s\n' \
      "${C_YELLOW}" "${C_RESET}" "${C_BOLD}" "${DOMAIN}" "${C_RESET}" "${C_BOLD}" "${PORT}" "${C_RESET}"
  else
    printf '  %s1.%s Forward %s%s%s (with WebSocket upgrades) to http://127.0.0.1:%s\n' \
      "${C_YELLOW}" "${C_RESET}" "${C_BOLD}" "${PUBLIC_URL}" "${C_RESET}" "${PORT}"
  fi

  printf '  %s2.%s Paste into CodexHost -> Settings -> Remote Access:\n\n' "${C_CYAN}" "${C_RESET}"
  printf '     %s%s%s\n\n' "${C_BOLD}" "${pairing_link}" "${C_RESET}"

  if (( has_systemd == 1 )); then
    printf '  %sLogs:      journalctl -u %s -f%s\n' "${C_DIM}" "${SERVICE_NAME}" "${C_RESET}"
    if (( AUTO_UPDATE_ACTIVE == 1 )); then
      printf '  %sUpdates:   daily 03:00-05:00 (disable: systemctl disable --now %s.timer)%s\n' \
        "${C_DIM}" "${UPDATER_SERVICE_NAME}" "${C_RESET}"
    fi
  else
    printf '  %sStart:     %s%s\n' "${C_DIM}" "$(format_exec_start)" "${C_RESET}"
  fi
  local escaped_data_dir
  escaped_data_dir="$(printf '%q' "${DATA_DIR}")"
  printf '  %sUninstall: curl -fsSL https://dl.chost.dev/install.sh | sudo bash -s -- --uninstall --data-dir %s%s\n' \
    "${C_DIM}" "${escaped_data_dir}" "${C_RESET}"
  return 0
}

binary_supports_self_update() {
  local bin="$1"
  [[ -x "${bin}" ]] || return 1
  if ! grep -qa 'codexhost-relay-v2 self-update' "${bin}" 2>/dev/null; then
    return 1
  fi
  "${bin}" self-update --help >/dev/null 2>&1
}

disable_and_remove_auto_update_timer() {
  if [[ -f "${UPDATER_TIMER_FILE}" || -f "${UPDATER_SERVICE_FILE}" ]]; then
    systemctl stop "${UPDATER_SERVICE_NAME}.timer" >/dev/null 2>&1 || true
    systemctl disable "${UPDATER_SERVICE_NAME}.timer" >/dev/null 2>&1 || true
    systemctl stop "${UPDATER_SERVICE_NAME}.service" >/dev/null 2>&1 || true
    rm -f "${UPDATER_TIMER_FILE}" "${UPDATER_SERVICE_FILE}"
  fi
}

configure_auto_update_timer() {
  AUTO_UPDATE_ACTIVE=0
  if is_container_env; then
    return 0
  fi
  if (( AUTO_UPDATE == 0 )); then
    disable_and_remove_auto_update_timer
    return 0
  fi
  if ! binary_supports_self_update "${BIN_PATH}"; then
    warn "Installed binary does not support self-update; skipping daily auto-update timer."
    disable_and_remove_auto_update_timer
    return 0
  fi

  cat > "${UPDATER_SERVICE_FILE}" <<EOF
[Unit]
Description=CodexHost Relay v2 Auto Updater
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${BIN_PATH} self-update --service-name ${SERVICE_NAME}
EOF

  cat > "${UPDATER_TIMER_FILE}" <<EOF
[Unit]
Description=Daily CodexHost Relay v2 Auto Update Check

[Timer]
OnCalendar=*-*-* 03:00:00
RandomizedDelaySec=2h
Persistent=true

[Install]
WantedBy=timers.target
EOF

  AUTO_UPDATE_ACTIVE=1
}

parse_existing_service_config() {
  if [[ ! -f "${SERVICE_FILE}" ]]; then
    die "Existing service file ${SERVICE_FILE} not found. Run without --upgrade for a fresh installation."
  fi
  local exec_line=""
  exec_line="$(grep -E '^[[:space:]]*ExecStart=' "${SERVICE_FILE}" | tail -n 1 | sed -E 's/^[[:space:]]*ExecStart=[[:space:]]*//' || true)"
  if [[ -z "${exec_line}" ]]; then
    die "Could not find ExecStart in ${SERVICE_FILE}."
  fi

  local tokens=()
  local i=0 len=${#exec_line} cur="" quote="" ch next
  while (( i < len )); do
    ch="${exec_line:i:1}"
    if [[ -n "${quote}" ]]; then
      if [[ "${ch}" == "\\" && "${quote}" == '"' ]] && (( i + 1 < len )); then
        next="${exec_line:i+1:1}"
        cur+="${next}"
        i=$(( i + 2 ))
        continue
      fi
      if [[ "${ch}" == "${quote}" ]]; then
        quote=""
      else
        cur+="${ch}"
      fi
    else
      case "${ch}" in
        "'"|'"')
          quote="${ch}"
          ;;
        " "|$'\t')
          if [[ -n "${cur}" ]]; then
            tokens+=("${cur}")
            cur=""
          fi
          ;;
        *)
          cur+="${ch}"
          ;;
      esac
    fi
    i=$(( i + 1 ))
  done
  if [[ -n "${cur}" ]]; then
    tokens+=("${cur}")
  fi

  DOMAIN=""
  LISTEN_ADDR=""
  PORT=""
  PUBLIC_URL=""
  TLS_SELF_SIGNED=0
  local idx=1
  while (( idx < ${#tokens[@]} )); do
    local tok="${tokens[$idx]}"
    case "${tok}" in
      --listen)
        LISTEN_ADDR="${tokens[$(( idx + 1 ))]:-}"
        idx=$(( idx + 2 ))
        ;;
      --listen=*)
        LISTEN_ADDR="${tok#*=}"
        idx=$(( idx + 1 ))
        ;;
      --data-dir)
        DATA_DIR="${tokens[$(( idx + 1 ))]:-${DATA_DIR}}"
        idx=$(( idx + 2 ))
        ;;
      --data-dir=*)
        DATA_DIR="${tok#*=}"
        idx=$(( idx + 1 ))
        ;;
      --tls-domain)
        DOMAIN="${tokens[$(( idx + 1 ))]:-}"
        idx=$(( idx + 2 ))
        ;;
      --tls-domain=*)
        DOMAIN="${tok#*=}"
        idx=$(( idx + 1 ))
        ;;
      --public-url)
        PUBLIC_URL="${tokens[$(( idx + 1 ))]:-}"
        idx=$(( idx + 2 ))
        ;;
      --public-url=*)
        PUBLIC_URL="${tok#*=}"
        idx=$(( idx + 1 ))
        ;;
      --tls-self-signed)
        TLS_SELF_SIGNED=1
        idx=$(( idx + 1 ))
        ;;
      --tls-self-signed=true|--tls-self-signed=1)
        TLS_SELF_SIGNED=1
        idx=$(( idx + 1 ))
        ;;
      *)
        idx=$(( idx + 1 ))
        ;;
    esac
  done

  if [[ -n "${DOMAIN}" ]]; then
    MODE="domain"
    LISTEN_ADDR="${LISTEN_ADDR:-:443}"
  elif (( TLS_SELF_SIGNED == 1 )); then
    MODE="bare-ip"
    LISTEN_ADDR="${LISTEN_ADDR:-:18443}"
  else
    MODE="proxy"
    LISTEN_ADDR="${LISTEN_ADDR:-127.0.0.1:8080}"
  fi
  PORT="${LISTEN_ADDR##*:}"
}

print_upgrade_summary() {
  local has_systemd="$1"
  local display_ver="${LIVE_VERSION:-${RESOLVED_VERSION}}"
  display_ver="v${display_ver#v}"

  printf '\n'
  if (( has_systemd == 1 && HEALTH_OK == 0 )); then
    printf '%s✗%s %sRelay v2 failed health check on %s%s\n\n' "${C_RED}" "${C_RESET}" "${C_BOLD}" "${LISTEN_ADDR}" "${C_RESET}"
    printf '  Status: systemctl status %s --no-pager\n' "${SERVICE_NAME}"
    printf '  Logs:   journalctl -u %s -n 30 --no-pager\n' "${SERVICE_NAME}"
    return 1
  fi

  if (( has_systemd == 1 )); then
    if [[ -n "${HEALTH_DETAIL}" ]]; then
      printf '%s✓%s %sRelay v2 upgraded to %s on %s%s %s(%s)%s\n' \
        "${C_GREEN}" "${C_RESET}" "${C_BOLD}" "${display_ver}" "${LISTEN_ADDR}" "${C_RESET}" \
        "${C_DIM}" "${HEALTH_DETAIL}" "${C_RESET}"
    else
      printf '%s✓%s %sRelay v2 upgraded to %s on %s%s\n' \
        "${C_GREEN}" "${C_RESET}" "${C_BOLD}" "${display_ver}" "${LISTEN_ADDR}" "${C_RESET}"
    fi
    printf '  %sConfig:    preserved %s%s\n' "${C_DIM}" "${SERVICE_FILE}" "${C_RESET}"
    if (( AUTO_UPDATE_ACTIVE == 1 )); then
      printf '  %sUpdates:   daily 03:00-05:00 (disable: systemctl disable --now %s.timer)%s\n' \
        "${C_DIM}" "${UPDATER_SERVICE_NAME}" "${C_RESET}"
    fi
  else
    printf '%s✓%s %sRelay v2 upgraded to %s%s\n' "${C_GREEN}" "${C_RESET}" "${C_BOLD}" "${display_ver}" "${C_RESET}"
  fi
  return 0
}

upgrade_relay() {
  local has_systemd=0
  if is_systemd_active; then
    has_systemd=1
  fi

  parse_existing_service_config

  if (( has_systemd == 1 )); then
    printf '[2/3] Configuring auto-update timer...'
    configure_auto_update_timer
    systemctl daemon-reload
    systemctl restart "${SERVICE_NAME}"
    if (( AUTO_UPDATE_ACTIVE == 1 )); then
      systemctl enable --now "${UPDATER_SERVICE_NAME}.timer" >/dev/null 2>&1 || systemctl enable --now "${UPDATER_SERVICE_NAME}.timer"
    fi
    printf ' %s✓%s\n' "${C_GREEN}" "${C_RESET}"

    printf '[3/3] Verifying health...'
    if verify_local_health; then
      printf ' %s✓%s\n' "${C_GREEN}" "${C_RESET}"
    else
      printf ' %s✗%s\n' "${C_RED}" "${C_RESET}"
    fi
  else
    printf '[2/3] Configuring auto-update timer... %sskipped (no systemd)%s\n' "${C_DIM}" "${C_RESET}"
    printf '[3/3] Verifying health... %sskipped%s\n' "${C_DIM}" "${C_RESET}"
  fi

  if ! print_upgrade_summary "${has_systemd}"; then
    exit 1
  fi
}

main() {
  trap cleanup EXIT
  init_colors
  if [[ $# -gt 0 ]]; then
    parse_args "$@"
  else
    parse_args
  fi

  local os_name raw_arch arch
  os_name="$(uname -s)"
  if [[ "${os_name}" != "Linux" ]]; then
    die "Unsupported OS: ${os_name}. This installer only supports Linux."
  fi

  if [[ "$(id -u)" -ne 0 ]]; then
    die "Please run as root (e.g. pipe into 'sudo bash')."
  fi

  if (( UNINSTALL == 1 )); then
    uninstall_relay
    return 0
  fi

  raw_arch="$(uname -m)"
  case "${raw_arch}" in
    x86_64|amd64)
      arch="amd64"
      ;;
    aarch64|arm64)
      arch="arm64"
      ;;
    *)
      die "Unsupported CPU architecture: ${raw_arch} (supported: amd64, arm64)"
      ;;
  esac

  if ! command -v curl >/dev/null 2>&1; then
    die "curl is required. Install curl and retry."
  fi

  if (( UPGRADE == 1 )) && [[ ! -f "${SERVICE_FILE}" ]]; then
    die "Existing service file ${SERVICE_FILE} not found. Run without --upgrade for a fresh installation."
  fi

  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/codexhost-relay-v2.XXXXXX")"
  ASSET_NAME="${BIN_NAME}-linux-${arch}"

  # Resolve latest version tag (never hit CNB /releases/latest/download/<binary> directly)
  resolve_release_metadata

  local expected_sha=""
  if [[ -f "${WORK_DIR}/release-manifest.json" ]]; then
    expected_sha="$(extract_manifest_asset_sha256 "${WORK_DIR}/release-manifest.json" "${ASSET_NAME}" || true)"
  fi

  # Race Range: bytes=0-0 probes between CNB and GitHub, then download with fallback
  race_binary_mirrors "${RELEASE_TAG}" "${ASSET_NAME}"

  mkdir -p "${BIN_DIR}"
  TMP_BIN="$(mktemp "${BIN_DIR}/.${BIN_NAME}.tmp.XXXXXX")"
  download_binary_with_fallback "${TMP_BIN}" "${expected_sha}"
  chmod 0755 "${TMP_BIN}"
  mv -f "${TMP_BIN}" "${BIN_PATH}"
  TMP_BIN=""

  if (( UPGRADE == 1 )); then
    upgrade_relay
    return 0
  fi

  # Detect public IPv4 in bare-ip mode when --public-url is not overridden
  if [[ "${MODE}" == "bare-ip" && -z "${PUBLIC_URL}" ]]; then
    local detected_ip=""
    if detected_ip="$(detect_public_ipv4)"; then
      PUBLIC_URL="https://${detected_ip}:${PORT}"
      PUBLIC_IP_DETECTED=1
    else
      PUBLIC_URL="https://<your-server-ip>:${PORT}"
      PUBLIC_IP_DETECTED=0
    fi
  fi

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
  elif [[ "${MODE}" == "domain" ]]; then
    SERVE_ARGS+=(--tls-domain "${DOMAIN}" --acme-http-listen ":80")
    LINK_ARGS+=(--tls-domain "${DOMAIN}")
    if [[ -n "${ACME_EMAIL}" ]]; then
      SERVE_ARGS+=(--acme-email "${ACME_EMAIL}")
    fi
  fi

  if (( PUBLIC_IP_DETECTED == 1 )); then
    SERVE_ARGS+=(--public-url "${PUBLIC_URL}")
  fi

  local has_systemd=0
  if is_systemd_active; then
    has_systemd=1
  fi

  mkdir -p "${DATA_DIR}"
  chmod 0700 "${DATA_DIR}"

  local pairing_link
  pairing_link="$("${BIN_PATH}" link "${LINK_ARGS[@]}")"

  if (( has_systemd == 1 )); then
    printf '[2/3] Configuring service...'
    ensure_service_user
    chown -R "${SERVICE_USER}:${SERVICE_USER}" "${DATA_DIR}"
    chmod 0700 "${DATA_DIR}"

    local cap_line=""
    if [[ "${MODE}" == "domain" ]] || (( PORT < 1024 )); then
      cap_line=$'\nAmbientCapabilities=CAP_NET_BIND_SERVICE'
    fi

    local exec_start
    exec_start="$(format_exec_start)"
    cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=CodexHost Relay v2
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
ExecStart=${exec_start}
Restart=always
RestartSec=2
LimitNOFILE=65536${cap_line}

[Install]
WantedBy=multi-user.target
EOF

    configure_auto_update_timer

    systemctl daemon-reload
    if systemctl is-active --quiet "${SERVICE_NAME}"; then
      systemctl enable "${SERVICE_NAME}" >/dev/null 2>&1 || true
      systemctl restart "${SERVICE_NAME}"
    else
      systemctl enable --now "${SERVICE_NAME}" >/dev/null 2>&1 || systemctl enable --now "${SERVICE_NAME}"
    fi
    if (( AUTO_UPDATE_ACTIVE == 1 )); then
      systemctl enable --now "${UPDATER_SERVICE_NAME}.timer" >/dev/null 2>&1 || systemctl enable --now "${UPDATER_SERVICE_NAME}.timer"
    fi
    printf ' %s✓%s\n' "${C_GREEN}" "${C_RESET}"

    printf '[3/3] Verifying health...'
    if verify_local_health; then
      printf ' %s✓%s\n' "${C_GREEN}" "${C_RESET}"
    else
      printf ' %s✗%s\n' "${C_RED}" "${C_RESET}"
    fi
  else
    printf '[2/3] Configuring service... %sskipped (no systemd)%s\n' "${C_DIM}" "${C_RESET}"
    printf '[3/3] Verifying health... %sskipped%s\n' "${C_DIM}" "${C_RESET}"
  fi

  if ! print_summary "${has_systemd}" "${pairing_link}"; then
    exit 1
  fi
}

if [[ -z "${BASH_SOURCE[0]:-}" || "${BASH_SOURCE[0]}" == "$0" ]]; then
  if [[ $# -gt 0 ]]; then
    main "$@"
  else
    main
  fi
fi
