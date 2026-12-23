set -uo pipefail
export LOGS="$TMPDIR/logs"; mkdir "$LOGS"
NAMES="publication-parallel-pins managed-worker-bundle-pins"
# Two files at a time, as in the ordinary root tests. Each keeps its own log.
printf "%s\n" $NAMES | xargs -P 2 -I NAME sh -c "node --test --test-concurrency=1 --test-reporter=spec test/NAME.test.ts > $LOGS/NAME.log 2>&1 || touch $LOGS/NAME.failed"
failed=0
for name in $NAMES; do
  echo "== $name"; cat "$LOGS/$name.log"
  if [ -e "$LOGS/$name.failed" ]; then echo "FAILED FILE $name"; failed=1; fi
done
node --no-warnings check/digests.mjs || failed=1
exit "$failed"
