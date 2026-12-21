#!/usr/bin/env bash
set -euo pipefail

# CodexHost macOS one-line installer.
# Downloads the latest verified DMG (via the official gateway, R2, and CNB
# mirrors with GitHub fallback), installs codexhost.app into /Applications (or
# ~/Applications if /Applications is not writable), and clears
# com.apple.quarantine without requiring sudo or touching your Keychain.

OFFICIAL_REPO="BytePioneer-AI/codex-host"
EXT_STATS_BASE_URL="https://ext-stats.chost.dev"
R2_BASE_URL="https://dl.chost.dev/releases"
CNB_BASE_URL="https://cnb.cool/${OFFICIAL_REPO}/-/releases"

REPO="${CODEXHOST_RELEASE_REPO:-$OFFICIAL_REPO}"
VERSION="${CODEXHOST_VERSION:-}"
INSTALL_DIR="${CODEXHOST_INSTALL_DIR:-}"

TMP_DIR=""
MOUNT_DIR=""
STAGED_APP=""
BACKUP_APP=""

die() {
  echo "codexhost install: $*" >&2
  exit 1
}

is_official_repo() {
  [[ "$REPO" == "$OFFICIAL_REPO" ]]
}

is_valid_version() {
  local version="$1"
  local pattern='^[0-9A-Za-z._+-]+$'
  [[ -n "$version" && "$version" =~ $pattern && "$version" != *".."* ]]
}

is_valid_sha256() {
  local digest="$1"
  local pattern='^[0-9a-fA-F]{64}$'
  [[ "$digest" =~ $pattern ]]
}

sha256_file() {
  local file="$1"
  if [[ -x "/usr/bin/shasum" ]]; then
    /usr/bin/shasum -a 256 "$file" | awk '{ print tolower($1) }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{ print tolower($1) }'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{ print tolower($1) }'
  else
    die "no SHA-256 utility found"
  fi
}

detect_arch() {
  local machine
  machine="$(uname -m)"
  # If running inside a Rosetta-translated shell on Apple Silicon, install arm64.
  if [[ "$machine" == "x86_64" ]] && [[ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" == "1" ]]; then
    echo "arm64"
    return
  fi
  case "$machine" in
    arm64|aarch64) echo "arm64" ;;
    x86_64) echo "x64" ;;
    *) die "unsupported macOS architecture: $machine" ;;
  esac
}

extract_json_string_field() {
  local file="$1"
  local key="$2"
  awk -v target_key="$key" '
    BEGIN {
      in_str = 0; esc = 0; str_buf = ""; capture = 0
      depth = 0; arr_depth = 0
      expect_key = 0; expect_val = 0; cur_key = ""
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
                if (cur_key == target_key) {
                  print str_buf
                  exit 0
                }
                expect_val = 0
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
          in_str = 1
          esc = 0
          str_buf = ""
          capture = (depth == 1 && arr_depth == 0 && (expect_key || (expect_val && cur_key == target_key)))
        } else if (c == "{") {
          if (depth == 1 && arr_depth == 0 && expect_val) {
            expect_val = 0
          }
          depth++
          if (depth == 1 && arr_depth == 0) {
            expect_key = 1
            expect_val = 0
            cur_key = ""
          }
        } else if (c == "}") {
          if (depth > 0) depth--
          if (depth == 1 && arr_depth == 0) {
            expect_val = 0
          }
        } else if (c == "[") {
          if (depth == 1 && arr_depth == 0 && expect_val) {
            expect_val = 0
          }
          arr_depth++
        } else if (c == "]") {
          if (arr_depth > 0) arr_depth--
          if (depth == 1 && arr_depth == 0) {
            expect_val = 0
          }
        } else if (depth == 1 && arr_depth == 0) {
          if (c == ":") {
            expect_val = 1
          } else if (c == ",") {
            expect_key = 1
            expect_val = 0
            cur_key = ""
          } else if (expect_val) {
            expect_val = 0
          }
        }
      }
    }
  ' "$file"
}

extract_manifest_asset_sha256() {
  local file="$1"
  local asset_name="$2"
  awk -v target_name="$asset_name" '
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
          in_str = 1
          esc = 0
          str_buf = ""
          capture = (depth == 1 && arr_depth == 0 && expect_key) || \
                    (in_assets && depth == 2 && arr_depth == 1 && \
                     (a_expect_key || (a_expect_val && (a_key == "name" || a_key == "sha256"))))
        } else if (c == "{") {
          if (depth == 1 && arr_depth == 0 && expect_val) {
            expect_val = 0
          } else if (in_assets && depth == 2 && arr_depth == 1 && a_expect_val) {
            a_expect_val = 0
          }
          depth++
          if (depth == 1 && arr_depth == 0) {
            expect_key = 1
            expect_val = 0
            cur_key = ""
          } else if (in_assets && depth == 2 && arr_depth == 1) {
            a_expect_key = 1
            a_expect_val = 0
            a_key = ""
            obj_name = ""
            obj_sha = ""
          }
        } else if (c == "}") {
          if (in_assets && depth == 2 && arr_depth == 1) {
            if (obj_name == target_name && obj_sha != "") {
              print tolower(obj_sha)
              exit 0
            }
            obj_name = ""
            obj_sha = ""
            a_expect_key = 0
            a_expect_val = 0
            a_key = ""
          }
          if (depth > 0) depth--
          if (depth == 1 && arr_depth == 0) {
            expect_val = 0
          } else if (in_assets && depth == 2 && arr_depth == 1) {
            a_expect_val = 0
          }
        } else if (c == "[") {
          if (depth == 1 && arr_depth == 0 && expect_val) {
            if (cur_key == "assets") in_assets = 1
            expect_val = 0
          } else if (in_assets && depth == 2 && arr_depth == 1 && a_expect_val) {
            a_expect_val = 0
          }
          arr_depth++
        } else if (c == "]") {
          if (in_assets && depth == 1 && arr_depth == 1) {
            in_assets = 0
          }
          if (arr_depth > 0) arr_depth--
          if (depth == 1 && arr_depth == 0) {
            expect_val = 0
          } else if (in_assets && depth == 2 && arr_depth == 1) {
            a_expect_val = 0
          }
        } else if (depth == 1 && arr_depth == 0) {
          if (c == ":") {
            expect_val = 1
          } else if (c == ",") {
            expect_key = 1
            expect_val = 0
            cur_key = ""
          } else if (expect_val) {
            expect_val = 0
          }
        } else if (in_assets && depth == 2 && arr_depth == 1) {
          if (c == ":") {
            a_expect_val = 1
          } else if (c == ",") {
            a_expect_key = 1
            a_expect_val = 0
            a_key = ""
          } else if (a_expect_val) {
            a_expect_val = 0
          }
        }
      }
    }
  ' "$file"
}

fetch_metadata() {
  local url="$1"
  local dest="$2"
  rm -f "$dest"
  curl -fsSL --proto '=https' --proto-redir '=https' --max-redirs 5 --connect-timeout 6 --max-time 12 "$url" -o "$dest" 2>/dev/null
}

release_mirror_urls() {
  local kind="$1"
  local tag="${2:-}"
  local asset="${3:-}"
  case "$kind" in
    latest-manifest)
      if is_official_repo; then
        printf '%s\n' \
          "${EXT_STATS_BASE_URL}/release/latest.json" \
          "${R2_BASE_URL}/latest/release-manifest.json" \
          "${CNB_BASE_URL}/latest/download/release-manifest.json"
      fi
      printf '%s\n' "https://github.com/${REPO}/releases/latest/download/release-manifest.json"
      ;;
    tag-manifest)
      if is_official_repo; then
        printf '%s\n' \
          "${R2_BASE_URL}/${tag}/release-manifest.json" \
          "${CNB_BASE_URL}/download/${tag}/release-manifest.json"
      fi
      printf '%s\n' "https://github.com/${REPO}/releases/download/${tag}/release-manifest.json"
      ;;
    checksums)
      if is_official_repo; then
        printf '%s\n' \
          "${R2_BASE_URL}/${tag}/SHA256SUMS.txt" \
          "${CNB_BASE_URL}/download/${tag}/SHA256SUMS.txt"
      fi
      printf '%s\n' "https://github.com/${REPO}/releases/download/${tag}/SHA256SUMS.txt"
      ;;
    asset)
      if is_official_repo; then
        printf '%s\n' \
          "${EXT_STATS_BASE_URL}/dl/${tag}/${asset}" \
          "${R2_BASE_URL}/${tag}/${asset}" \
          "${CNB_BASE_URL}/download/${tag}/${asset}"
      fi
      printf '%s\n' "https://github.com/${REPO}/releases/download/${tag}/${asset}"
      ;;
    *)
      die "unknown mirror url kind: ${kind}"
      ;;
  esac
}

resolve_version() {
  if [[ -n "$VERSION" ]]; then
    local explicit="${VERSION#v}"
    if ! is_valid_version "$explicit"; then
      die "invalid CODEXHOST_VERSION: ${VERSION}"
    fi
    echo "$explicit"
    return
  fi

  local cache_file="${1:-}"
  local tmp_meta url tag version
  tmp_meta="$(mktemp "${TMPDIR:-/tmp}/codexhost-meta.XXXXXX")"

  while IFS= read -r url; do
    [[ -z "$url" ]] && continue
    if fetch_metadata "$url" "$tmp_meta"; then
      tag="$(extract_json_string_field "$tmp_meta" "tagName")"
      version="${tag#v}"
      if is_valid_version "$version"; then
        if [[ -n "$cache_file" ]]; then
          cp "$tmp_meta" "$cache_file"
        fi
        rm -f "$tmp_meta"
        echo "$version"
        return
      fi
    fi
  done < <(release_mirror_urls latest-manifest)

  if ! is_official_repo && fetch_metadata "https://api.github.com/repos/${REPO}/releases/latest" "$tmp_meta"; then
    tag="$(extract_json_string_field "$tmp_meta" "tag_name")"
    version="${tag#v}"
    if is_valid_version "$version"; then
      rm -f "$tmp_meta"
      echo "$version"
      return
    fi
  fi

  rm -f "$tmp_meta"
  die "could not determine the latest release version"
}

extract_sha256_from_manifest() {
  local file="$1"
  local dmg_name="$2"
  local expected_tag="$3"
  local require_tag="$4"
  local manifest_tag sha

  manifest_tag="$(extract_json_string_field "$file" "tagName")"
  if [[ "$require_tag" == "1" ]]; then
    if [[ "$manifest_tag" != "$expected_tag" ]]; then
      return 1
    fi
  elif [[ -n "$manifest_tag" && "$manifest_tag" != "$expected_tag" ]]; then
    return 1
  fi

  sha="$(extract_manifest_asset_sha256 "$file" "$dmg_name")"
  if is_valid_sha256 "$sha"; then
    printf '%s\n' "$sha" | tr '[:upper:]' '[:lower:]'
    return 0
  fi
  return 1
}

resolve_expected_sha256() {
  local tag="$1"
  local dmg_name="$2"
  local work_dir="$3"
  local cached_manifest="${4:-}"
  local manifest_file="${work_dir}/release-manifest.json"
  local sums_file="${work_dir}/SHA256SUMS.txt"
  local sha="" url

  if [[ -n "$cached_manifest" && -f "$cached_manifest" ]]; then
    if sha="$(extract_sha256_from_manifest "$cached_manifest" "$dmg_name" "$tag" "1")"; then
      echo "$sha"
      return 0
    fi
  fi

  if is_official_repo && [[ -z "$cached_manifest" || ! -f "$cached_manifest" ]]; then
    if fetch_metadata "${EXT_STATS_BASE_URL}/release/latest.json" "$manifest_file"; then
      if sha="$(extract_sha256_from_manifest "$manifest_file" "$dmg_name" "$tag" "1")"; then
        echo "$sha"
        return 0
      fi
    fi
  fi

  while IFS= read -r url; do
    [[ -z "$url" ]] && continue
    if fetch_metadata "$url" "$manifest_file"; then
      if sha="$(extract_sha256_from_manifest "$manifest_file" "$dmg_name" "$tag" "0")"; then
        echo "$sha"
        return 0
      fi
    fi
  done < <(release_mirror_urls tag-manifest "$tag")

  while IFS= read -r url; do
    [[ -z "$url" ]] && continue
    if fetch_metadata "$url" "$sums_file"; then
      sha="$(awk -v file="$dmg_name" '$2 == file || $2 == "*" file { print tolower($1); exit }' "$sums_file")"
      if is_valid_sha256 "$sha"; then
        echo "$sha"
        return 0
      fi
    fi
  done < <(release_mirror_urls checksums "$tag")

  return 1
}

download_and_verify_dmg() {
  local tag="$1"
  local dmg_name="$2"
  local dmg_path="$3"
  local expected_sha="${4:-}"
  local urls=()
  local url
  local total
  local index=0
  local actual_sha=""
  local last_error=""

  while IFS= read -r url; do
    [[ -z "$url" ]] && continue
    urls+=("$url")
  done < <(release_mirror_urls asset "$tag" "$dmg_name")

  if is_official_repo && [[ -z "$expected_sha" ]]; then
    die "could not resolve expected SHA-256 checksum for ${dmg_name}"
  fi

  total="${#urls[@]}"
  for url in "${urls[@]}"; do
    index=$((index + 1))
    rm -f "$dmg_path"
    if ! curl -fL --proto '=https' --proto-redir '=https' --max-redirs 5 --connect-timeout 10 --progress-bar "$url" -o "$dmg_path"; then
      rm -f "$dmg_path"
      last_error="download failed from ${url}"
      if (( index < total )); then
        echo "codexhost install: ${last_error}, trying fallback mirror..." >&2
      fi
      continue
    fi

    if [[ -n "$expected_sha" ]]; then
      actual_sha="$(sha256_file "$dmg_path")"
      if [[ "$actual_sha" != "$expected_sha" ]]; then
        rm -f "$dmg_path"
        last_error="SHA-256 mismatch for ${dmg_name} (expected ${expected_sha}, got ${actual_sha})"
        if (( index < total )); then
          echo "codexhost install: ${last_error}, trying fallback mirror..." >&2
        fi
        continue
      fi
      echo "==> Verified SHA-256 checksum."
    fi

    return 0
  done

  rm -f "$dmg_path"
  die "failed to download verified ${dmg_name} (${last_error:-all sources failed})"
}

choose_install_dir() {
  if [[ -n "$INSTALL_DIR" ]]; then
    mkdir -p "$INSTALL_DIR"
    echo "$INSTALL_DIR"
    return
  fi
  if [[ -d "/Applications" && -w "/Applications" ]]; then
    echo "/Applications"
    return
  fi
  mkdir -p "$HOME/Applications"
  echo "$HOME/Applications"
}

cleanup() {
  if [[ -n "$MOUNT_DIR" && -d "$MOUNT_DIR" ]] && mount | grep -Fq "on ${MOUNT_DIR} "; then
    /usr/bin/hdiutil detach "$MOUNT_DIR" -quiet 2>/dev/null || /usr/bin/hdiutil detach "$MOUNT_DIR" -force -quiet 2>/dev/null || true
  fi
  if [[ -n "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
  if [[ -n "$STAGED_APP" ]]; then
    rm -rf "$STAGED_APP"
  fi
}

codesign_output_has_developer_id() {
  printf '%s\n' "$1" | grep -Eq '^[[:space:]]*Authority=[[:space:]]*Developer ID Application:' &&
    printf '%s\n' "$1" | grep -Eq '^[[:space:]]*Authority=[[:space:]]*Developer ID Certification Authority[[:space:]]*$' &&
    printf '%s\n' "$1" | grep -Eq '^[[:space:]]*Authority=[[:space:]]*Apple Root CA[[:space:]]*$'
}

is_developer_id_signed_app() {
  local app_path="$1"
  local details
  details="$(/usr/bin/codesign -dvv "$app_path" 2>&1 || true)"
  codesign_output_has_developer_id "$details"
}

main() {
  if [[ "$(uname -s)" != "Darwin" ]]; then
    die "this installer is for macOS only"
  fi

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/codexhost-install.XXXXXX")"
  MOUNT_DIR="${TMP_DIR}/mount"
  trap cleanup EXIT

  local arch resolved_version tag dmg_name target_dir target_app dmg_path latest_manifest expected_sha
  arch="$(detect_arch)"
  latest_manifest="${TMP_DIR}/latest-manifest.json"
  resolved_version="$(resolve_version "$latest_manifest")"
  tag="v${resolved_version}"
  dmg_name="codexhost-${resolved_version}-macos-${arch}.dmg"
  target_dir="$(choose_install_dir)"
  target_app="${target_dir}/codexhost.app"
  dmg_path="${TMP_DIR}/${dmg_name}"
  STAGED_APP="${target_dir}/.codexhost-install-$$.app"
  BACKUP_APP="${target_dir}/.codexhost-backup-$$.app"

  echo "==> Downloading CodexHost ${tag} (macos-${arch})..."
  expected_sha="$(resolve_expected_sha256 "$tag" "$dmg_name" "$TMP_DIR" "$latest_manifest" || true)"
  download_and_verify_dmg "$tag" "$dmg_name" "$dmg_path" "$expected_sha"

  echo "==> Installing to ${target_app}..."
  mkdir -p "$MOUNT_DIR"
  /usr/bin/hdiutil attach "$dmg_path" -nobrowse -readonly -mountpoint "$MOUNT_DIR" -quiet

  if [[ ! -d "${MOUNT_DIR}/codexhost.app" ]]; then
    die "codexhost.app was not found inside ${dmg_name}"
  fi

  rm -rf "$STAGED_APP"
  /usr/bin/ditto "${MOUNT_DIR}/codexhost.app" "$STAGED_APP"
  /usr/bin/hdiutil detach "$MOUNT_DIR" -quiet || true

  /usr/bin/xattr -dr com.apple.quarantine "$STAGED_APP" 2>/dev/null || true
  /usr/bin/codesign --verify --deep --strict "$STAGED_APP" >/dev/null

  if [[ -d "$target_app" ]]; then
    rm -rf "$BACKUP_APP"
    mv "$target_app" "$BACKUP_APP"
  fi
  if ! mv "$STAGED_APP" "$target_app"; then
    if [[ -d "$BACKUP_APP" ]]; then
      mv "$BACKUP_APP" "$target_app" || true
    fi
    die "failed to move codexhost.app into ${target_dir}"
  fi
  rm -rf "$BACKUP_APP"

  local has_developer_id=0
  if is_developer_id_signed_app "$target_app"; then
    has_developer_id=1
  fi

  # If the app is not officially Developer ID signed and the user previously opted
  # into local code signing, re-sign automatically.
  local signing_config="${CODEXHOST_DATA_DIR:-${HOME}/.codexhost}/macos-local-signing-v1.json"
  if [[ "$has_developer_id" -eq 0 && -f "$signing_config" && -x "${target_app}/Contents/MacOS/codexhost" ]]; then
    "${target_app}/Contents/MacOS/codexhost" macos-signing setup --app "$target_app" >/dev/null 2>&1 || true
  fi

  local lsregister="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
  local shell_app="$target_app/Contents/Helpers/CodexHost.app"
  "$lsregister" -f "$target_app" >/dev/null 2>&1 || true
  if [[ -d "$shell_app" ]]; then
    "$lsregister" -f "$shell_app" >/dev/null 2>&1 || true
  fi

  echo ""
  echo "CodexHost ${tag} installed to ${target_app}"
  echo "You can open CodexHost from Applications or Spotlight without Gatekeeper warnings."
  if [[ "$has_developer_id" -eq 0 ]]; then
    echo "Optional: to keep macOS notification/microphone permissions across future updates, enable 'Local signing' in Settings -> Updates (or run '${target_app}/Contents/MacOS/codexhost' macos-signing setup)."
  fi
}

if [[ "${BASH_SOURCE[0]:-}" == "$0" || -z "${BASH_SOURCE[0]:-}" ]]; then
  main "$@"
fi
