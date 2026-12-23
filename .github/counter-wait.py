# Side branch only, never to be merged. With a wait of only 3 s the new tests must fail, by an assertion.
# A failed test leaves a request asking the test's standing clock for ever, hence the forced exit.
import subprocess, sys
P = "services/public-result-store.ts"; OLD = "const WARMING_MS = 15_000;"
GUARDS = {
 "public-result-store": ["a visitor in the first moment shares the warm-up's check: one full check",
   "a warm-up's check that hangs holds a visitor up until it is 15 s old, whenever they came",
   "the wait for an opening and the one for a warm-up's check do not add up"],
 "public-clip-page": ["a visitor in the first moment after a restart causes no second check of the page"],
}
source = open(P, encoding="utf-8").read(); assert source.count(OLD) == 1
bad = 0
try:
    open(P, "w", encoding="utf-8").write(source.replace(OLD, "const WARMING_MS = 3_000;"))
    runs = {n: subprocess.Popen(["timeout", "-k", "5", "120", "node", "--test", "--test-force-exit", "--test-timeout=60000", "--test-reporter=spec", f"test/{n}.test.ts"],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True) for n in GUARDS}
    for n, run in runs.items():
        out = run.communicate()[0]
        failed = {l.strip()[2:].rsplit(" (", 1)[0] for l in out.splitlines() if l.strip().startswith("\u2716 ")} - {"failing tests:"}
        missed = [g for g in GUARDS[n] if g not in failed]
        fine = run.returncode == 1 and not missed and "AssertionError" in out
        print(f"COUNTER {n}: {'fails as it must' if fine else 'NOT GUARDED'}, exit {run.returncode}; failed: {sorted(failed)}; missed: {missed}")
        if not fine: bad = 1; print(out[-6000:])
finally:
    open(P, "w", encoding="utf-8").write(source)
sys.exit(bad)
