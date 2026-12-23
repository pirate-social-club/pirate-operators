set -uo pipefail
export LOGS="$TMPDIR/logs"; mkdir "$LOGS"
NAMES="publication-parallel-pins community-pin-reconciliation posting-rpc-budget publication-permission-end posting-fewer-waits recognition-reservation-recovery recognition-reservation-integration catalog-intent-read-budget web2-catalog-confirm-expiry release-service managed-worker-bundle-pins owner-publication community-publication community-jobs-latency web2-permission-end posted-before-listed lost-song-across-revisions recognition-quick-checks community-publication-diagnostic first-song-driver linux-community-pin-timing linux-community-publication-pins web2-parked-song-upgrade configuration-pin-recovery funded-pin community-release-api web2-host-inspect community-publication-receipt web2-publication-fee-truthful-wait"
# Two files at a time, as in the ordinary root tests. Each keeps its own log.
printf "%s\n" $NAMES | xargs -P 2 -I NAME sh -c "node --test --test-concurrency=1 --test-reporter=spec test/NAME.test.ts > $LOGS/NAME.log 2>&1 || touch $LOGS/NAME.failed"
failed=0
for name in $NAMES; do
  echo "== $name"; cat "$LOGS/$name.log"
  if [ -e "$LOGS/$name.failed" ]; then echo "FAILED FILE $name"; failed=1; fi
done
# Counter-checks: each breaks one rule in the source, and its test must notice.
counter() { # name file test
  if ! node check/break.mjs "$1"; then echo "COUNTER $1: NOT APPLIED"; failed=1; return; fi
  if timeout 600 node --test --test-concurrency=1 --test-reporter=spec "test/$3.test.ts" > "$LOGS/counter-$1.log" 2>&1; then echo "COUNTER $1: STAYED GREEN"; failed=1
  else echo "COUNTER $1: red as it should be"; grep -E "^ *✖" "$LOGS/counter-$1.log" | sort -u | head -8; fi
  git checkout -q -- "$2"
}
counter manifest-last services/first-song-driver.ts publication-parallel-pins
counter no-read-back services/first-song-driver.ts publication-parallel-pins
counter status-forgets-manifest services/community-jobs.ts community-pin-reconciliation
counter answer-by-content services/first-song-driver.ts posting-fewer-waits
counter answer-more-than-once services/first-song-driver.ts posting-fewer-waits
exit "$failed"
