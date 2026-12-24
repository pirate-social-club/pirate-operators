import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile), program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");

// Ways to fail: a script confirms that the old server is gone; the opened copy, with
// every key in the clear, stays; it goes before its content is in place.
test("only a person at a terminal can bring a copy back, and the opened copy goes once it is placed", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "setup-return-"))), opened = join(base, "opened"), choices = join(base, "choices.json");
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(opened, "keys"), { recursive: true, mode: 0o700 });
  await writeFile(join(opened, "keys/a"), "key", { mode: 0o600 });
  const copySha256 = "a".repeat(64);
  const setup = async (returning: object, way: { terminal?: boolean; fail?: boolean } = {}) => {
    await writeFile(choices, JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname: "a.example", serverIpv4: "203.0.113.10",
      features: [], serviceUser: "u", shipment: { directory: "/srv/x", sha256: "1".repeat(64) }, returning }));
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
way, sent = json.loads(sys.argv[4]), []
class Checked(m.Setup):
    def node(self, script, *args, **options):
        if way.get("fail"): raise m.Stop("injected")
        sent.append([args[1], json.loads(Path(args[3]).read_text())]); return {}
    def save(self, name, result): self.done[name] = result; return result
    def timing(self, *args): pass
class Machine(m.Host):
    setup = keys = library = Path(sys.argv[3])
    def interactive(self): return way.get("terminal", False)
    def ask(self, prompt): return "203.0.113.5"
    def own(self, path): pass
try:
    s = Checked(Machine(), m.load_choices(sys.argv[2]))
    s.recorded()
    s.state = s.root / "state"
    s.done["tools"] = "/tools/release"  # The step before it unpacked the release there.
    (s.root / "requests").mkdir(parents=True, exist_ok=True)
    s.step("returned", s.returned)
    s.remove_opened()
    print(json.dumps({"fixed": s.fixed["returning"], "sent": sent}))
except m.Stop as stop: print(json.dumps(stop.report))`, program, choices, base, JSON.stringify(way)]);
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  };
  const good = { directory: opened, copySha256 };
  assert.deepEqual(await setup({ ...good, oldServer: "203.0.113.5" }), { error: "choices_fields_invalid" });
  assert.deepEqual(await setup({ ...good, copySha256: "short" }), { error: "choices_sha256_invalid" });
  assert.deepEqual(await setup(good), { error: "return_needs_a_terminal" });
  await symlink(opened, join(base, "link"));
  assert.deepEqual(await setup({ ...good, directory: join(base, "link") }, { terminal: true }), { error: "return_folder_unsafe" });
  assert.deepEqual(await setup(good, { terminal: true, fail: true }), { error: "injected" });
  assert.deepEqual(await readdir(join(opened, "keys")), ["a"], "a failed step keeps the opened copy");
  const done = await setup(good, { terminal: true });
  assert.equal(done.fixed, copySha256);
  assert.equal(done.sent[0][0], "return-place");
  assert.deepEqual([done.sent[0][1].opened, done.sent[0][1].oldServer, done.sent[0][1].copySha256, done.sent[0][1].migrationPlan],
    [opened, "203.0.113.5", copySha256, "/tools/release/migration-plan.json"]);
  assert(!(await readdir(base)).includes("opened"));
});
