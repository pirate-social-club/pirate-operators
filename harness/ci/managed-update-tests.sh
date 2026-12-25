#!/usr/bin/env bash
# Each script installs its own provider stand-ins and changes process state.
set -euo pipefail
node_bin=$(command -v node)
uid=$(id -u)
gid=$(id -g)
log=$(mktemp)
trap 'rm -- "$log"' EXIT

check_script() {
  local script="harness/$1.test.mjs"
  shift
  echo "Running $script"
  "$@" "$node_bin" "$script" | tee "$log" || return 1
  # A script that exits without reaching its assertions is not a pass.
  grep -Eq '^[1-9][0-9]* passed, 0 failed$' "$log" || return 1
  if grep -q '^SKIPPED ' "$log"; then return 1; fi
  if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
    printf '%s — %s\n\n' "$script" "$(tail -1 "$log")" >> "$GITHUB_STEP_SUMMARY"
  fi
}

case "${1:-}" in
  offline)
    failed=0
    for name in managed-worker-update managed-worker-update-package \
      managed-install-cloud-receipt managed-machine-worker-update managed-worker-update-callers
    do
      check_script "$name" sudo --preserve-env=HOME,PATH unshare --net --setgid "$gid" --setuid "$uid" -- || failed=1
    done
    exit "$failed"
    ;;
  wrapper)
    # The wrapper starts its own no-swap scope. Start outside that scope so
    # the test also exercises the case where the user bus is unavailable.
    export XDG_RUNTIME_DIR="/run/user/$uid"
    export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
    sudo systemctl start "user@$uid.service"
    check_script managed-worker-update-wrapper systemd-run --user --quiet --pipe --wait \
      --collect --working-directory="$PWD" --
    ;;
  *) echo "Expected offline or wrapper" >&2; exit 2 ;;
esac
