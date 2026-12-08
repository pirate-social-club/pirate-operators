#!/usr/bin/env bash
set -euo pipefail

# Bounded, cache-friendly installer for Ubuntu 24.04 CI dependencies
# (ffmpeg and Playwright Chromium system dependencies + browser binaries).

WORK_DIR=""

log() { printf '[ci-deps] %s\n' "$*"; }
die() { printf '[ci-deps] ERROR: %s\n' "$*" >&2; exit 1; }

ensure_work_dir() {
  if [[ -z "$WORK_DIR" ]]; then
    WORK_DIR="$(mktemp -d)"
    chmod 0755 "$WORK_DIR"
  fi
}

cleanup() {
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
    rm -rf "$WORK_DIR" 2>/dev/null || sudo rm -rf "$WORK_DIR" 2>/dev/null || true
  fi
}
trap cleanup EXIT

run_with_timeout() {
  local seconds="$1"; shift
  timeout --kill-after=10 "$seconds" "$@"
}

# Derive Playwright's ubuntu24.04 Chromium system dependency list from the
# installed playwright-core nativeDeps table at runtime so bumps stay in sync.
playwright_ubuntu24_chromium_packages() {
  local app_dir="$1"
  [[ -n "$app_dir" ]] || die "playwright-chromium profile requires --app-dir"
  node - "$app_dir" <<'NODE'
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const appDir = process.argv[2];
const pwDir = path.join(appDir, "node_modules", "playwright-core");
const arch = process.arch === "arm64" ? "arm64" : "x64";
const platform = `ubuntu24.04-${arch}`;

let depsTable;
const directPath = path.join(pwDir, "lib", "server", "registry", "nativeDeps.js");
if (fs.existsSync(directPath)) {
  depsTable = require(directPath).deps;
} else {
  const bundlePath = path.join(pwDir, "lib", "coreBundle.js");
  if (!fs.existsSync(bundlePath)) {
    throw new Error(`playwright-core nativeDeps source not found under ${pwDir}`);
  }
  const src = fs.readFileSync(bundlePath, "utf8");
  const marker = '"packages/playwright-core/src/server/registry/nativeDeps.ts"() {';
  const start = src.indexOf(marker);
  if (start === -1) {
    throw new Error(`nativeDeps table marker not found in ${bundlePath}`);
  }
  const bodyStart = start + marker.length;
  const end = src.indexOf("\n  }\n});", bodyStart);
  if (end === -1) {
    throw new Error(`nativeDeps table end not found in ${bundlePath}`);
  }
  const sandbox = { deps: undefined };
  vm.runInNewContext(src.slice(bodyStart, end), sandbox, { timeout: 2000 });
  depsTable = sandbox.deps;
}

const entry = depsTable && depsTable[platform];
if (!entry || !Array.isArray(entry.tools) || !Array.isArray(entry.chromium)) {
  throw new Error(`missing tools/chromium entries for ${platform}`);
}
const pkgs = Array.from(new Set([...entry.tools, ...entry.chromium])).sort();
if (pkgs.length < 10 || !pkgs.every((p) => /^[a-z0-9][a-z0-9+.-]+$/.test(p))) {
  throw new Error(`unexpected package list for ${platform}`);
}
process.stdout.write(pkgs.join("\n") + "\n");
NODE
}

profile_packages() {
  local profile="$1" app_dir="${2:-}"
  case "$profile" in
    ffmpeg) printf '%s\n' ffmpeg ;;
    playwright-chromium) playwright_ubuntu24_chromium_packages "$app_dir" ;;
    *) die "unknown profile: ${profile}" ;;
  esac
}

resolve_os_arch() {
  printf '%s-%s\n' "$(uname -s | tr '[:upper:]' '[:lower:]')" "$(uname -m)"
}

resolve_image_id() {
  local os_arch image_os image_ver
  os_arch="$(resolve_os_arch)"
  image_os="${ImageOS:-linux}"
  image_ver="${ImageVersion:-}"
  if [[ -z "$image_ver" && -r /etc/os-release ]]; then
    image_ver="$(awk -F= '$1 == "VERSION_ID" { gsub(/"/, "", $2); print $2 }' /etc/os-release)"
  fi
  if [[ -z "$image_ver" ]]; then
    image_ver="unknown"
  fi
  printf '%s-%s-%s\n' "$image_os" "$image_ver" "$os_arch"
}

resolve_package_hash() {
  local profile="$1"
  local app_dir="${2:-}"
  profile_packages "$profile" "$app_dir" | LC_ALL=C sort -u | sha256sum | cut -c1-16
}

resolve_playwright_version() {
  local app_dir="$1"
  local pkg_json="${app_dir}/node_modules/playwright-core/package.json"
  if [[ ! -f "$pkg_json" ]]; then
    die "playwright-core package.json not found at ${pkg_json}"
  fi
  node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$pkg_json"
}

emit_output() {
  local key="$1"
  local value="$2"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf '%s=%s\n' "$key" "$value" >> "$GITHUB_OUTPUT"
  fi
  log "${key}=${value}"
}

cmd_resolve_keys() {
  local profile=""
  local app_dir=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --profile) profile="${2:-}"; shift 2 ;;
      --app-dir) app_dir="${2:-}"; shift 2 ;;
      *) die "unknown resolve-keys argument: $1" ;;
    esac
  done
  [[ -n "$profile" ]] || die "resolve-keys requires --profile"

  local image_id pkg_hash apt_key apt_cache_dir
  image_id="$(resolve_image_id)"
  pkg_hash="$(resolve_package_hash "$profile" "$app_dir")"
  apt_key="ci-apt-debs-v1-${profile}-${image_id}-${pkg_hash}"
  apt_cache_dir="${RUNNER_TEMP:-/tmp}/pirate-apt-cache/${profile}"

  emit_output "image_id" "$image_id"
  emit_output "pkg_hash" "$pkg_hash"
  emit_output "apt_key" "$apt_key"
  emit_output "apt_cache_dir" "$apt_cache_dir"

  if [[ -n "$app_dir" ]]; then
    local os_arch pw_version browser_key
    os_arch="$(resolve_os_arch)"
    pw_version="$(resolve_playwright_version "$app_dir")"
    browser_key="ci-playwright-browsers-v1-chromium-${os_arch}-${pw_version}"
    emit_output "playwright_version" "$pw_version"
    emit_output "browser_key" "$browser_key"
  fi
}

packages_all_installed() {
  local pkg status
  for pkg in "$@"; do
    status="$(dpkg-query -W -f='${Status}\n' "$pkg" 2>/dev/null || true)"
    if [[ "$status" != "install ok installed" ]]; then
      return 1
    fi
  done
  return 0
}

verify_ffmpeg_version() {
  local version_line
  ffmpeg -version
  ffprobe -version
  version_line="$(ffmpeg -version | head -n 1)"
  if [[ ! "$version_line" =~ ^ffmpeg\ version\ (7:)?6\.1\. ]]; then
    die "expected Ubuntu 24.04 ffmpeg 6.1.x, got: ${version_line}"
  fi
}

# Install local .deb files strictly by file path with empty apt sources/lists
# so apt-get never contacts remote repositories and never requires /var/lib/apt/lists.
# Worst-case bound: 150s + 10s --kill-after = 160s (~3.7x margin over 41s warm dpkg).
install_debs_offline() {
  ensure_work_dir
  local offline_dir="${WORK_DIR}/offline"
  mkdir -p "${offline_dir}/lists/partial" "${offline_dir}/empty.list.d"
  : > "${offline_dir}/empty.list"
  run_with_timeout 150 sudo DEBIAN_FRONTEND=noninteractive apt-get \
    -o "Dir::Etc::sourcelist=${offline_dir}/empty.list" \
    -o "Dir::Etc::sourceparts=${offline_dir}/empty.list.d" \
    -o "Dir::State::lists=${offline_dir}/lists" \
    -o APT::Sandbox::User=root \
    -o Dpkg::Options::=--force-confdef \
    -o Dpkg::Options::=--force-confold \
    install -y --no-install-recommends \
    "$@"
}

write_fallback_sources() {
  local mirror="$1"
  local sec_mirror="$2"
  local list_file="$3"
  local keyring="/usr/share/keyrings/ubuntu-archive-keyring.gpg"
  local signed=""
  if [[ -r "$keyring" ]]; then
    signed="[signed-by=${keyring}] "
  fi
  cat > "$list_file" <<EOF
deb ${signed}${mirror} noble main restricted universe multiverse
deb ${signed}${mirror} noble-updates main restricted universe multiverse
deb ${signed}${mirror} noble-backports main restricted universe multiverse
deb ${signed}${sec_mirror} noble-security main restricted universe multiverse
EOF
}

cmd_apt() {
  local profile=""
  local app_dir=""
  local cache_dir=""
  # Worst-case wall time (with --kill-after=10 on every timeout):
  #   3 download attempts: 3 * ((25 + 10) + (55 + 10)) = 300s
  #   retry sleeps: 5 + 10 = 15s
  #   offline install: 150 + 10 = 160s (x2 if a warm cache hit falls back = 320s)
  #   total: 475s (7m55s) cold, 635s (10m35s) warm-fallback -> fits inside 12m step timeout.
  local max_attempts=3
  local update_timeout=25
  local download_timeout=55

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --profile) profile="${2:-}"; shift 2 ;;
      --app-dir) app_dir="${2:-}"; shift 2 ;;
      --cache-dir) cache_dir="${2:-}"; shift 2 ;;
      --max-attempts) max_attempts="${2:-}"; shift 2 ;;
      *) die "unknown apt argument: $1" ;;
    esac
  done
  [[ -n "$profile" ]] || die "apt requires --profile"
  [[ -n "$cache_dir" ]] || die "apt requires --cache-dir"
  if [[ "$cache_dir" != /* ]]; then
    cache_dir="${PWD}/${cache_dir}"
  fi

  mapfile -t packages < <(profile_packages "$profile" "$app_dir")
  local pkg_hash
  pkg_hash="$(printf '%s\n' "${packages[@]}" | LC_ALL=C sort -u | sha256sum | cut -c1-16)"

  if [[ "$profile" == "ffmpeg" ]] && command -v ffmpeg >/dev/null 2>&1 && command -v ffprobe >/dev/null 2>&1; then
    log "ffmpeg and ffprobe are already present; skipping apt install"
    emit_output "cache_ready" "false"
    verify_ffmpeg_version
    return 0
  fi

  if packages_all_installed "${packages[@]}"; then
    log "all packages for ${profile} are already installed; skipping apt install"
    emit_output "cache_ready" "false"
    if [[ "$profile" == "ffmpeg" ]]; then
      verify_ffmpeg_version
    fi
    return 0
  fi

  local marker="${cache_dir}/.complete"
  if [[ -f "$marker" ]]; then
    shopt -s nullglob
    local cached_debs=("${cache_dir}"/*.deb)
    shopt -u nullglob
    log "cache hit for ${profile}: found ${#cached_debs[@]} cached .deb files in ${cache_dir}"
    if [[ "${#cached_debs[@]}" -gt 0 ]] && install_debs_offline "${cached_debs[@]}" && packages_all_installed "${packages[@]}"; then
      log "apt: installed ${#cached_debs[@]} cached debs offline (${profile})"
      emit_output "cache_ready" "false"
      if [[ "$profile" == "ffmpeg" ]]; then
        verify_ffmpeg_version
      fi
      return 0
    fi
    log "WARNING: offline install from cache failed for ${profile}; falling back to bounded-retry online download"
    rm -f "$marker"
  else
    log "cache miss for ${profile}: downloading .deb files with bounded retries"
  fi

  ensure_work_dir
  local download_dir="${WORK_DIR}/archives"
  local fb_lists_dir="${WORK_DIR}/fb-lists"
  local fb_parts_dir="${WORK_DIR}/fb-empty.list.d"
  local fb_list_file="${WORK_DIR}/fallback.list"
  mkdir -p "${download_dir}/partial" "${fb_lists_dir}/partial" "$fb_parts_dir"
  chmod 0755 "$download_dir" "$fb_lists_dir" "$fb_parts_dir"
  if id -u _apt >/dev/null 2>&1; then
    sudo chown _apt:root "${download_dir}/partial" "${fb_lists_dir}/partial"
  else
    chmod 0777 "${download_dir}/partial" "${fb_lists_dir}/partial"
  fi

  local apt_opts=(
    -o Acquire::Retries=2
    -o Acquire::http::Timeout=15
    -o Acquire::https::Timeout=15
    -o Acquire::http::Pipeline-Depth=0
    -o Acquire::ForceIPv4=true
  )

  local downloaded=0 attempt rc sleep_s
  local fb_opts=(
    -o "Dir::Etc::sourcelist=${fb_list_file}"
    -o "Dir::Etc::sourceparts=${fb_parts_dir}"
    -o "Dir::State::lists=${fb_lists_dir}"
  )
  for attempt in $(seq 1 "$max_attempts"); do
    local source_opts=() source_label="default-runner-mirror"
    if [[ "$attempt" -eq 2 ]]; then
      write_fallback_sources "http://azure.archive.ubuntu.com/ubuntu" "http://azure.archive.ubuntu.com/ubuntu" "$fb_list_file"
      source_opts=("${fb_opts[@]}")
      source_label="azure.archive.ubuntu.com"
    elif [[ "$attempt" -ge 3 ]]; then
      write_fallback_sources "http://archive.ubuntu.com/ubuntu" "http://security.ubuntu.com/ubuntu" "$fb_list_file"
      source_opts=("${fb_opts[@]}")
      source_label="archive.ubuntu.com"
    fi

    log "apt download attempt ${attempt}/${max_attempts} for ${profile} (source=${source_label})"
    sudo rm -f "${download_dir}/lock" "${fb_lists_dir}/lock"
    sudo find "${fb_lists_dir}" -maxdepth 1 -type f -delete
    sudo find "${download_dir}/partial" "${fb_lists_dir}/partial" -mindepth 1 -delete
    if run_with_timeout "$update_timeout" sudo DEBIAN_FRONTEND=noninteractive apt-get "${apt_opts[@]}" "${source_opts[@]}" update; then
      if run_with_timeout "$download_timeout" sudo DEBIAN_FRONTEND=noninteractive apt-get "${apt_opts[@]}" "${source_opts[@]}" \
        -o "Dir::Cache::archives=${download_dir}" \
        install -y --download-only --no-install-recommends "${packages[@]}"; then
        downloaded=1
        break
      else
        rc=$?
        log "apt-get install --download-only failed on attempt ${attempt}/${max_attempts} (source=${source_label}, exit ${rc})"
      fi
    else
      rc=$?
      log "apt-get update failed on attempt ${attempt}/${max_attempts} (source=${source_label}, exit ${rc})"
    fi

    if [[ "$attempt" -lt "$max_attempts" ]]; then
      sleep_s=$((attempt * 5))
      log "retrying after ${sleep_s}s"
      sleep "$sleep_s"
    fi
  done

  [[ "$downloaded" -eq 1 ]] || die "apt download for ${profile} failed after ${max_attempts} attempts"

  rm -rf "$cache_dir"
  mkdir -p "$cache_dir"
  shopt -s nullglob
  local downloaded_debs=("${download_dir}"/*.deb)
  if [[ "${#downloaded_debs[@]}" -gt 0 ]]; then
    cp "${downloaded_debs[@]}" "${cache_dir}/"
    chmod 0644 "${cache_dir}"/*.deb
  fi
  local staged_debs=("${cache_dir}"/*.deb)
  shopt -u nullglob
  log "staged ${#staged_debs[@]} .deb files into ${cache_dir}"
  if [[ "${#staged_debs[@]}" -gt 0 ]]; then
    install_debs_offline "${staged_debs[@]}"
  fi
  packages_all_installed "${packages[@]}" || die "post-install verification failed for ${profile}"

  printf 'profile=%s\npkg_hash=%s\n' "$profile" "$pkg_hash" > "$marker"
  log "apt: downloaded and installed ${#staged_debs[@]} debs (${profile})"
  emit_output "cache_ready" "true"
  [[ "$profile" != "ffmpeg" ]] || verify_ffmpeg_version
}

cmd_playwright_browser() {
  # Worst-case wall time (with --kill-after=10):
  #   3 attempts * (75 + 10) + sleeps (5 + 10) = 270s (4m30s) -> fits inside 6m step timeout.
  local app_dir="" browser="chromium" max_attempts=3 attempt_timeout=75
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --app-dir) app_dir="${2:-}"; shift 2 ;;
      --browser) browser="${2:-}"; shift 2 ;;
      --max-attempts) max_attempts="${2:-}"; shift 2 ;;
      *) die "unknown playwright-browser argument: $1" ;;
    esac
  done
  [[ -n "$app_dir" ]] || die "playwright-browser requires --app-dir"
  local pw_bin="${app_dir}/node_modules/.bin/playwright"
  [[ -x "$pw_bin" ]] || die "playwright CLI not found at ${pw_bin}"

  local attempt rc sleep_s
  for attempt in $(seq 1 "$max_attempts"); do
    log "playwright install ${browser} attempt ${attempt}/${max_attempts} (${app_dir})"
    if run_with_timeout "$attempt_timeout" env PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=30000 \
      "$pw_bin" install "$browser"; then
      log "playwright ${browser} ready"
      return 0
    else
      rc=$?
      log "playwright install ${browser} failed on attempt ${attempt}/${max_attempts} (exit ${rc})"
    fi
    if [[ "$attempt" -lt "$max_attempts" ]]; then
      sleep_s=$((attempt * 5))
      log "retrying after ${sleep_s}s"
      sleep "$sleep_s"
    fi
  done
  die "playwright install ${browser} failed after ${max_attempts} attempts"
}

main() {
  local subcommand="${1:-}"
  shift || true
  case "$subcommand" in
    resolve-keys) cmd_resolve_keys "$@" ;;
    apt) cmd_apt "$@" ;;
    playwright-browser) cmd_playwright_browser "$@" ;;
    *) die "usage: $0 <resolve-keys|apt|playwright-browser> [args...]" ;;
  esac
}

main "$@"
