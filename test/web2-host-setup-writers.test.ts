// The first host setup run, which comes before every approval, names containers
// that installation would refuse. Docker's replies are invented, in its format.
// Ways this can fail:
// 1. A stopped container of an earlier installation passes, even one with the
//    name that this installation will use.
// 2. A read-only mount, a tmpfs, an empty source, a named volume or a neighbouring folder is refused.
// 3. The report leaves out the name, ID or path, or shows another container's settings.
// 4. Setup makes a folder, records the step or removes a container anyway.
// 5. It cannot continue after the container is gone.
// 6. A container that appeared after the first run reaches the review.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");
const DRIVER = `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base, containers, step, seen = Path(sys.argv[2]), json.loads(sys.argv[3]), sys.argv[4], []
class Machine(m.Host):
    setup, keys, library, runtime = base / "s", base / "k", base / "lib", base / "run"
    def port_free(self, port): return not any(row.get("Running") for row in containers)
    def root(self, argv, **options):
        args = argv[3:]
        seen.append(args[:2])
        if args[:2] == ["container", "ls"]:
            assert "--all" in args
            return 0, "".join(row["Id"] + "\\n" for row in containers)
        assert args[0] == "inspect" and "Env" not in args[4] and args[5:] == [row["Id"] for row in containers]
        return 0, "".join(json.dumps({k: row[k] for k in ("Id", "Name", "Mounts")}) + "\\n" for row in containers)
class Checked(m.Setup):
    def docker_held(self): pass
    def node(self, *args, **options): return 0, json.dumps({"ok": True, "refusals": []})
(base / "s/a-example").mkdir(parents=True, exist_ok=True)
setup = Checked(Machine(), {"hostname": "a.example", "ports": {"front": 1, "inner": 2, "upstream": 3}})
setup.done = {"verify": {"release": str(base / "release"), "plans": str(base / "state/plans")}}
setup.place(setup.done["verify"])
setup.host = base
report = None
try: setup.step("clear", setup.clear) if step == "clear" else setup.preflight()
except m.Stop as stop: report = stop.report
print(json.dumps({"report": report, "seen": seen, "done": "clear" in setup.done, "name": setup.name, "runtime": str(setup.run_dir)}))
`;

test("setup names every container that could write to the community's storage before anything is approved", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "setup-writers-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const state = join(base, "state");
  const container = (n: string, name: string, ...mounts: Array<[string, boolean, string?]>) => ({
    Id: n.repeat(64), Name: "/" + name, Config: { Env: ["SECRET=never-shown"] },
    Mounts: mounts.map(([Source, RW, Type = "bind"]) => ({ Type, Source, Destination: "/x", RW })),
  });
  const setup = async (containers: object[], step = "clear") => {
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", DRIVER, program, base, JSON.stringify(containers), step]);
    return JSON.parse(stdout.trim().split("\n").at(-1)!) as {
      report: null | { error: string; containers: object[]; remedy: string }; seen: string[][]; done: boolean; name: string; runtime: string;
    };
  };
  const harmless = [
    container("d", "reader", [join(state, "data"), false]),
    container("e", "neighbour", [state + "-2/data", true], [join(state, "data-old"), true]),
    container("f", "volume", ["/var/lib/docker/volumes/other/_data", true, "volume"]),
    { ...container("0", "plain"), Mounts: null },
    container("2", "memory-only", ["", true, "tmpfs"], [join(state, "data"), true, "tmpfs"]),
    container("3", "empty-source", ["", true, "volume"], ["", true]),
    container("4", "disk-reader", ["/", false]),
  ];
  const clean = await setup(harmless);
  assert.deepEqual([clean.report, clean.done], [null, true]);
  assert.equal((await setup([])).report, null);

  const conflicts = [
    container("a", "old-site", [join(state, "native"), true], [join(state, "data"), true], [join(state, "plans"), false]),
    container("b", clean.name, [join(state, "data/db"), true]),
    // A running one also holds the web ports. Its name must still come first.
    { ...container("c", "whole", [state, true], [clean.runtime, true]), Running: true },
  ];
  conflicts.push({ ...container("1", "whole-disk", ["/", true]), Running: false });
  for (const step of ["clear", "preflight"]) {
    const { report, seen, done } = await setup([...harmless, ...conflicts], step);
    assert.equal(report?.error, "unregistered_state_writer", step);
    assert.deepEqual(report.containers, [
      { name: "old-site", id: "a".repeat(64), paths: [join(state, "data"), join(state, "native")] },
      { name: clean.name, id: "b".repeat(64), paths: [join(state, "data/db")] },
      { name: "whole", id: "c".repeat(64), paths: [clean.runtime, state].sort() },
      { name: "whole-disk", id: "1".repeat(64), paths: ["/"] },
    ]);
    assert.match(report.remedy, /docker stop and docker rm/);
    assert(!JSON.stringify(report).includes("SECRET"));
    assert.equal(done, false);
    assert.deepEqual(seen, [["container", "ls"], ["inspect", "--type"]]);
    await assert.rejects(lstat(state), { code: "ENOENT" });
    assert.equal((await setup(harmless, step)).report, null);
  }
});
