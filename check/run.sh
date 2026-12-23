set -uo pipefail
export LOGS="$TMPDIR/logs"; mkdir "$LOGS"
NAMES="community-publication-receipt managed-worker-bundle-pins web2-production-paired-entry"
# Two files at a time, as in the ordinary root tests. Each keeps its own log.
printf "%s\n" $NAMES | xargs -P 2 -I NAME sh -c "node --test --test-concurrency=1 --test-reporter=spec test/NAME.test.ts > $LOGS/NAME.log 2>&1 || touch $LOGS/NAME.failed"
# The inspector refuses a loader from outside, so this one runs without NODE_OPTIONS, as in normal CI.
NAMES="$NAMES web2-host-inspect"; env -u NODE_OPTIONS node --test --test-concurrency=1 --test-reporter=spec test/web2-host-inspect.test.ts > $LOGS/web2-host-inspect.log 2>&1 || touch $LOGS/web2-host-inspect.failed
failed=0
for name in $NAMES; do
  echo "== $name"; cat "$LOGS/$name.log"
  if [ -e "$LOGS/$name.failed" ]; then echo "FAILED FILE $name"; failed=1; fi
done
exit "$failed"
