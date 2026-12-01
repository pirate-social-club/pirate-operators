#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  echo "usage: run-worker-successor-github-netns.sh INTEGRATION_ROOT" >&2
  exit 2
}

test $# -eq 1 || usage
test -d "$1" || { echo "missing integration directory" >&2; exit 2; }
integration_root=$(cd -- "$1" && pwd -P)
wizard_fixture="$integration_root/wizard-fixture"
test -d "$wizard_fixture" || { echo "missing Wizard fixture directory" >&2; exit 2; }
test -f "$integration_root/worker-candidate.mjs" || { echo "missing Worker candidate" >&2; exit 2; }

for command_path in /usr/bin/sudo /usr/bin/unshare /usr/bin/ip /usr/bin/setpriv /usr/bin/env /bin/bash; do
  test -x "$command_path" || { echo "missing executable: $command_path" >&2; exit 2; }
done
for command_name in node anvil dirname tee id; do
  command -v "$command_name" >/dev/null || { echo "missing command: $command_name" >&2; exit 2; }
done

uid=$(id -u)
gid=$(id -g)
test "$uid" -ne 0 || { echo "refusing to launch fixture as uid 0" >&2; exit 2; }
test "$gid" -ne 0 || { echo "refusing to launch fixture as gid 0" >&2; exit 2; }
home=${HOME:-}
test -n "$home" && test -d "$home" || { echo "HOME must be an existing directory" >&2; exit 2; }

node_path=$(command -v node)
anvil_path=$(command -v anvil)
test_path="$(dirname -- "$node_path"):$(dirname -- "$anvil_path"):/usr/bin:/bin"

cd -- "$wizard_fixture"
/usr/bin/sudo -n /usr/bin/unshare --net /bin/bash -c '
  set -euo pipefail
  /usr/bin/ip link set lo up
  exec /usr/bin/setpriv \
    --reuid="$1" \
    --regid="$2" \
    --clear-groups \
    --no-new-privs \
    --inh-caps=-all \
    --ambient-caps=-all \
    --bounding-set=-all \
    /usr/bin/env -i \
      PATH="$3" \
      HOME="$4" \
      JAZLEEUW_WIZARD_APPROVAL_RETRY_RECEIPT="$5/wizard-approval-retry.json" \
      JAZLEEUW_MOUNTED_SUCCESSOR_FIXTURE_RECEIPT="$5/wizard-mounted-successor.json" \
      JAZLEEUW_MOUNTED_SUCCESSOR_BUNDLE="$5/worker-candidate.mjs" \
      node --test --test-concurrency=1 --test-timeout=60000 \
      test/jazleeuw-wizard-approval-retry.test.ts test/jazleeuw-mounted-successor.test.ts
' bash "$uid" "$gid" "$test_path" "$home" "$integration_root" 2>&1 | tee "$integration_root/qualified-wizard-tests.tap"
