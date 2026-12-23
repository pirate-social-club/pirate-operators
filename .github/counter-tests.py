# Side branch only, never to be merged. Breaks one protection at a time and
# expects exactly the test that guards it to fail, by an assertion.
import subprocess, sys
R = "services/shared-recognition-reservations.ts"
CASES = [
 ("the final question before the provider is left out", R,
  "if(attempt&&check==='freshness') await attempt.verifyFreshAuthority();", "if(attempt) await attempt.verifyFreshAuthority();",
  "recognition-reservation-reuse", ["an intent changed after the authorization is never looked up"]),
 ("the question before a run without a lookup records is left out", R,
  "if(attempt && refreshedBeforeReady) await attempt.verifyFreshAuthority();", "if(attempt) await attempt.verifyFreshAuthority();",
  "recognition-reservation-reuse", ["a run without a lookup records nothing for a changed intent"]),
 ("the live question before a bind is written is left out", R,
  "await measure('preWriteMs',()=>verifyFreshIntentAndAuthority(p));\n            stage='reservation_write';\n            writeStarted=true;\n            r=await measure('writeMs',()=>s.bind(",
  "await measure('preWriteMs',verifyFreshAuthority);\n            stage='reservation_write';\n            writeStarted=true;\n            r=await measure('writeMs',()=>s.bind(",
  "recognition-reservation-reuse", ["a stored intent never binds a post once the live one has changed"]),
 ("the authorization answers from the attempt's memory", "packages/recognition/canonical-community.ts",
  "await liveSource(p);\n          const window", "await source(p);\n          const window",
  "recognition-reservation-reuse", ["a community read in the same process also proves the intent within the authorization"]),
 ("the owner check ignores a refusal", "services/shared-recognition-runtime.ts",
  '    const accepted="schema" in p?p:', '    if("schema" in p){await ports.read(p.jobId).catch(()=>null);const own=inputs.grants.get(p.communityId)!;return {validFrom:own.validFrom,expiresAt:own.expiresAt};}\n    const accepted="schema" in p?p:',
  "recognition-enrollment-reuse", [f"{effect}: an {what} replaced after the last answer before the owner check stops the paid request"
    for effect in ("upload", "verify") for what in ("owner record", "intent")]),
 ("the delayed message carries the running look's revision", "services/community-jobs.ts",
  "revision: job.revision + 1 }, { delaySeconds: 2 }", "revision: job.revision }, { delaySeconds: 2 }",
  "recognition-wakes-community", ["a look that is running when recognition ends is followed by another one after two seconds"]),
 ("anybody with a service key may call", "packages/recognition/canonical-protocol.ts",
  'payload.action !== "wake" || payload.signer === profile.signer', 'payload.action !== "wake" || true',
  "recognition-wakes-community", ["only the recognition service may call"]),
]
bad = 0
for title, path, old, new, name, guards in CASES:
    source = open(path, encoding="utf-8").read()
    if source.count(old) != 1:
        print(f"COUNTER {title}: PLACE FOUND {source.count(old)} TIMES"); bad += 1; continue
    try:
        open(path, "w", encoding="utf-8").write(source.replace(old, new))
        run = subprocess.run(["node", "--test", "--test-concurrency=1", "--test-reporter=spec", f"test/{name}.test.ts"],
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=600)
    except subprocess.TimeoutExpired:
        print(f"COUNTER {title}: NO END WITHIN 600 s"); bad += 1; continue
    finally:
        open(path, "w", encoding="utf-8").write(source)
    failed = {line.strip()[2:].rsplit(" (", 1)[0] for line in run.stdout.splitlines() if line.strip().startswith("\u2716 ")} - {"failing tests:"}
    missed = [guard for guard in guards if guard not in failed]
    fine = run.returncode != 0 and not missed and "AssertionError" in run.stdout
    print(f"COUNTER {title}: {'fails as it must' if fine else 'NOT GUARDED'}; failed: {sorted(failed)}; missed: {missed}")
    if not fine: bad += 1; print(run.stdout[-6000:])
sys.exit(1 if bad else 0)
