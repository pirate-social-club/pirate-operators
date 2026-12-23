# Side branch only, never to be merged. Takes back one change at a time and
# expects exactly the new test that needs it to fail, for the expected reason.
import hashlib, subprocess, sys
PROGRAM = "deploy/linux/web2-host-setup-cli.py"
CASES = [
 ("the renewal check demands Dance again", "deploy/linux/web2-renewal-host.ts",
  "          p.preassignedCommunityKey)) &&", "          p.preassignedCommunityKey &&\n          p.privatePracticeTemplate.dance)) &&",
  "web2-renewal-practice", ["renewal distinguishes untouched templates from partial activation, without Dance"], "web2_renewal_host_unsettled"),
 ("the start after a renewal demands Dance again", "deploy/linux/web2-renewal-boot.ts",
  "      (!p.privatePracticeTemplate || p.preassignedCommunityKey) &&",
  "      (!p.privatePracticeTemplate ||\n        (p.preassignedCommunityKey && p.privatePracticeTemplate.dance)) &&",
  "web2-renewal-practice", ["a start that completes a renewal accepts Learning without Dance"], "web2_renewal_cutover_changed"),
 ("setup accepts Study without Dance again", "deploy/linux/web2-host-setup/choices.py",
  '    require("dance" in c["features"] or not {"study", "karaoke"} & set(c["features"]), "study_and_karaoke_require_dance")\n', "",
  "web2-host-setup", ["setup refuses Study or Karaoke without Dance when it reads the choices"], "study_and_karaoke_require_dance"),
]
bad = 0
for title, path, old, new, name, guards, reason in CASES:
    source = open(path, encoding="utf-8").read()
    program = open(PROGRAM, encoding="utf-8").read()
    if source.count(old) != 1:
        print(f"COUNTER {title}: PLACE FOUND {source.count(old)} TIMES"); bad += 1; continue
    try:
        open(path, "w", encoding="utf-8").write(source.replace(old, new))
        # Setup runs no part whose digest differs, so its pin must follow.
        if path.endswith("choices.py"):
            pins = [hashlib.sha256(text.encode()).hexdigest() for text in (source, source.replace(old, new))]
            assert program.count(pins[0]) == 1
            open(PROGRAM, "w", encoding="utf-8").write(program.replace(*pins))
        run = subprocess.run(["node", "--test", "--test-concurrency=1", "--test-reporter=spec", f"test/{name}.test.ts"],
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=600)
    except subprocess.TimeoutExpired:
        print(f"COUNTER {title}: NO END WITHIN 600 s"); bad += 1; continue
    finally:
        open(path, "w", encoding="utf-8").write(source)
        open(PROGRAM, "w", encoding="utf-8").write(program)
    failed = {line.strip()[2:].rsplit(" (", 1)[0] for line in run.stdout.splitlines() if line.strip().startswith("\u2716 ")} - {"failing tests:"}
    fine = run.returncode != 0 and failed == set(guards) and reason in run.stdout
    print(f"COUNTER {title}: {'fails as it must' if fine else 'NOT AS EXPECTED'}; failed: {sorted(failed)}; expected: {guards}")
    if not fine: bad += 1; print(run.stdout[-6000:])
sys.exit(1 if bad else 0)
