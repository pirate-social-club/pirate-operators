#!/usr/bin/env bash
set -euo pipefail

# Bounded, cache-friendly installer for Ubuntu 24.04 CI dependencies
# (ffmpeg and Playwright Chromium system dependencies + browser binaries).

WORK_DIR=""

log() { printf '[ci-deps] %s\n' "$*"; }
die() { printf '[ci-deps] ERROR: %s\n' "$*" >&2; exit 1; }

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
  node -p "require(process.argv[1]).version" "$pkg_json"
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

# Install local .deb files strictly by file path (never by package name),
# so runners without /var/lib/apt/lists install completely offline.
install_debs_offline() {
  run_with_timeout 180 sudo DEBIAN_FRONTEND=noninteractive apt-get \
    -o APT::Sandbox::User=root \
    -o Dpkg::Options::=--force-confdef \
    -o Dpkg::Options::=--force-confold \
    install -y --no-download --no-install-recommends \
    "$@"
}

cmd_apt() {
  local profile=""
  local app_dir=""
  local cache_dir=""
  local max_attempts=3
  local update_timeout=45
  local download_timeout=90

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

  WORK_DIR="$(mktemp -d)"
  local download_dir="${WORK_DIR}/archives"
  mkdir -p "${download_dir}/partial"
  chmod 0755 "$WORK_DIR" "$download_dir"
  if id -u _apt >/dev/null 2>&1; then
    sudo chown _apt:root "${download_dir}/partial"
  else
    chmod 0777 "${download_dir}/partial"
  fi

  local apt_opts=(
    -o Acquire::Retries=2
    -o Acquire::http::Timeout=15
    -o Acquire::https::Timeout=15
    -o Acquire::http::Pipeline-Depth=0
    -o Acquire::ForceIPv4=true
  )

  local downloaded=0
  local attempt rc sleep_s
  for attempt in $(seq 1 "$max_attempts"); do
    log "apt download attempt ${attempt}/${max_attempts} for ${profile}"
    sudo rm -f "${download_dir}/lock"
    sudo find "${download_dir}/partial" -mindepth 1 -delete
    if run_with_timeout "$update_timeout" sudo DEBIAN_FRONTEND=noninteractive apt-get "${apt_opts[@]}" update; then
      if run_with_timeout "$download_timeout" sudo DEBIAN_FRONTEND=noninteractive apt-get "${apt_opts[@]}" \
        -o "Dir::Cache::archives=${download_dir}" \
        install -y --download-only --no-install-recommends "${packages[@]}"; then
        downloaded=1
        break
      else
        rc=$?
        log "apt-get install --download-only failed on attempt ${attempt}/${max_attempts} (exit ${rc})"
      fi
    else
      rc=$?
      log "apt-get update failed on attempt ${attempt}/${max_attempts} (exit ${rc})"
    fi

    if [[ "$attempt" -lt "$max_attempts" ]]; then
      sleep_s=$((attempt * 5))
      log "retrying after ${sleep_s}s"
      sleep "$sleep_s"
    fi
  done

  if [[ "$downloaded" -ne 1 ]]; then
    die "apt download for ${profile} failed after ${max_attempts} attempts"
  fi

  rm -rf "$cache_dir"
  mkdir -p "$cache_dir"
  shopt -s nullglob
  local downloaded_debs=("${download_dir}"/*.deb)
  shopt -u nullglob
  if [[ "${#downloaded_debs[@]}" -gt 0 ]]; then
    cp "${downloaded_debs[@]}" "${cache_dir}/"
    chmod 0644 "${cache_dir}"/*.deb
  fi
  log "staged ${#downloaded_debs[@]} .deb files into ${cache_dir}"

  shopt -s nullglob
  local staged_debs=("${cache_dir}"/*.deb)
  shopt -u nullglob
  if [[ "${#staged_debs[@]}" -gt 0 ]]; then
    install_debs_offline "${staged_debs[@]}"
  fi

  if ! packages_all_installed "${packages[@]}"; then
    die "post-install verification failed for ${profile}"
  fi

  printf 'profile=%s\npkg_hash=%s\n' "$profile" "$pkg_hash" > "$marker"
  log "apt: downloaded and installed ${#staged_debs[@]} debs (${profile})"
  emit_output "cache_ready" "true"

  if [[ "$profile" == "ffmpeg" ]]; then
    verify_ffmpeg_version
  fi
}

cmd_playwright_browser() {
  local app_dir=""
  local browser="chromium"
  local max_attempts=3
  local attempt_timeout=90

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
  if [[ ! -x "$pw_bin" ]]; then
    die "playwright CLI not found at ${pw_bin}"
  fi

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
