import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");
const secret = "invented-secret-value";
const FIRST = ["shipment", "engine", "caddy"], SECOND = ["tools", "image", "folders"];
const EARLY = ["choices", ...FIRST, "verify", "clear", ...SECOND, "issuer", "identities", "measure", "install"];
const LATE = ["prepare", "review", "signed", "temporary_agent", "provisioned", "credential", "agent_unit", "units", "ready"];
const PAUSE = { shipment: 40, engine: 160, caddy: 280, tools: 280, image: 160, folders: 40, issuer: 60 };

/** The real order, record and output. Only the work inside each step is invented. */
const DRIVER = `
import importlib.util, json, sys, threading, time
from pathlib import Path
spec = importlib.util.spec_from_file_location("setup", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
base, secret, pause, fail, services = Path(sys.argv[2]), sys.argv[3], json.loads(sys.argv[4]), sys.argv[5], sys.argv[6] == "true"
class Machine(m.Host):
    updates = type(m.Host.updates)(base / "system")
    setup, keys, library, runtime = base / "s", base / "k", base / "lib", base / "run"
    def check(self): pass
    def account(self, name, home): pass
    def own(self, path): pass
    def identity(self): return {}
together = {name: threading.Barrier(3) for name in ("first", "second")}
group = {**dict.fromkeys(("shipment", "engine", "caddy"), "first"), **dict.fromkeys(("tools", "image", "folders"), "second")}
def work(name, value):
    def action(self, *args):
        if name in group and not fail and pause: together[group[name]].wait(10)  # All three must be running at once.
        time.sleep(pause.get(name, 0) / 1000)
        if name == fail: raise m.Stop("injected_failure")
        return value
    return action
found = {"secret": secret, "path": str(base)}
values = {"verify": {"release": str(base / "release"), "plans": str(base / "state/plans")}, "identities": {"identities": {"communityId": "c"}}}
class Invented(m.Setup):
    def space(self): pass  # The invented shipment has no sizes.
    def compose(self): return found
    def owned(self, adopt): pass  # The invented folder step makes no state folder.
    def recognition(self): pass
    def preflight(self): pass
    def attend(self): pass
for name, method in {**{n: n for n in ("shipment", "engine", "caddy", "verify", "clear", "tools", "image", "folders", "issuer",
        "identities", "measure", "prepare", "review", "temporary_agent", "provisioned", "credential", "ready")},
        "install": "layout", "signed": "sign", "agent_unit": "agent", "units": "install_units"}.items():
    setattr(Invented, method, work(name, values.get(name, found)))
Invented.check = Invented.discussion = lambda self: None
m.Setup = Invented
m.load_choices = lambda path: {"hostname": "a.example", "serverIpv4": "203.0.113.10", "features": [], "drawingSender": False,
    "serviceUser": secret, "ports": {}, "shipment": {"sha256": "0" * 64}, **({"services": {}} if services else {})}
sys.exit(m.main(["choices", "--without-comments"], Machine()))
`;

async function host(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "timing-")), site = join(base, "s/a-example"), file = join(site, "timing.jsonl");
  t.after(() => rm(base, { recursive: true, force: true }));
  const setup = async ({ pause = {}, fail = "", services = true }: { pause?: object; fail?: string; services?: boolean } = {}) => {
    const done = await run("/usr/bin/python3", ["-I", "-B", "-c", DRIVER, program, base, secret, JSON.stringify(pause), fail, String(services)])
      .then(o => ({ ...o, code: 0 }), (e: { stdout: string; stderr: string; code: number }) => e);
    return { code: done.code, stderr: done.stderr, lines: done.stdout.split("\n").filter(Boolean) };
  };
  const text = () => readFile(file, "utf8");
  const timing = async () => (await text()).trim().split("\n")
    .map(line => JSON.parse(line) as { step: string; monotonicMs: number; elapsedMs: number });
  return { base, site, file, setup, text, timing };
}
const announced = (steps: string[]) => steps.map(step => `{"step": "${step}"}`).sort();

test("every sequential and parallel step records its own finish and duration, and nothing else", async t => {
  const { base, file, setup, text, timing } = await host(t);
  const done = await setup({ pause: PAUSE });
  assert.deepEqual([done.code, done.stderr], [0, ""]);
  const rows = await timing(), names = rows.map(row => row.step), row = (name: string) => rows.find(r => r.step === name)!;
  assert.deepEqual([...names].sort(), [...EARLY, ...LATE].sort());
  for (const line of (await text()).trim().split("\n"))
    assert.match(line, /^\{"step": "[a-z_]+", "monotonicMs": \d+, "elapsedMs": \d+\}$/);
  assert(!(await text()).includes(secret) && !(await text()).includes(base));
  assert.equal((await lstat(file)).mode & 0o7777, 0o600);
  // Each member of a group has its own duration, not that of the whole group.
  for (const [step, ms] of Object.entries(PAUSE)) assert(row(step).elapsedMs >= ms, step);
  for (const [short, long] of [["shipment", "caddy"], ["folders", "tools"]] as const) {
    assert(row(short).elapsedMs < row(long).elapsedMs, short);
    assert(row(short).monotonicMs < row(long).monotonicMs, short);
    // They overlapped: the longer one started before the shorter one finished.
    assert(row(long).monotonicMs - row(long).elapsedMs <= row(short).monotonicMs, long);
  }
  // Lines follow the clock, except inside a group: a step reads the clock first,
  // and one that runs beside it can still write its later line before it.
  const beside = (a: string, b: string) => [FIRST, SECOND].some(group => group.includes(a) && group.includes(b));
  for (const [i, r] of rows.entries()) for (const earlier of rows.slice(0, i))
    assert(beside(r.step, earlier.step) || r.monotonicMs >= earlier.monotonicMs, `${earlier.step}, ${r.step}`);
});

test("standard output, errors and the step record are what they were without timing", async t => {
  const { site, setup, timing } = await host(t);
  const waiting = await setup({ services: false });
  assert.deepEqual([waiting.code, waiting.stderr], [3, ""]);
  assert.deepEqual(JSON.parse(waiting.lines.at(-1)!).status, "awaiting_services");
  assert.deepEqual(waiting.lines.slice(0, -1).sort(), announced(EARLY));
  assert.equal((await timing()).length, EARLY.length);
  // A later run times only the steps that it runs.
  const done = await setup();
  assert.deepEqual([done.code, done.stderr, done.lines], [0, "", LATE.map(step => `{"step": "${step}"}`)]);
  assert.deepEqual((await timing()).slice(EARLY.length).map(row => row.step), LATE);
  const recorded = JSON.parse(await readFile(join(site, "steps.json"), "utf8"));
  assert.deepEqual(Object.keys(recorded).sort(), [...EARLY, ...LATE].sort());
  assert(!JSON.stringify(recorded).includes("elapsedMs"));
  assert.deepEqual([(await setup()).lines, (await timing()).length], [[], EARLY.length + LATE.length]);
});

test("a failed step has no timing, while the steps beside it keep theirs", async t => {
  const { setup, timing } = await host(t);
  const broken = await setup({ fail: "engine" });
  assert.deepEqual([broken.code, broken.stderr], [1, '{"error": "injected_failure"}\n']);
  assert.deepEqual((await timing()).map(row => row.step).sort(), ["caddy", "choices", "shipment"]);
  assert.equal((await setup()).code, 0);
  assert.equal((await timing()).filter(row => row.step === "engine").length, 1);
});

test("a timing file that cannot be written never stops setup, and a link is not followed", async t => {
  const blocked = await host(t);
  await mkdir(blocked.file, { recursive: true });
  await chmod(blocked.site, 0o755); // Even if the test runner uses umask 077.
  const first = await blocked.setup();
  assert.deepEqual([first.code, first.stderr], [0, ""]);
  const linked = await host(t), other = join(linked.base, "other");
  await mkdir(linked.site, { recursive: true });
  await chmod(linked.site, 0o755);
  await writeFile(other, "kept");
  await symlink(other, linked.file);
  const second = await linked.setup();
  assert.deepEqual([second.code, second.stderr], [0, ""]);
  assert.equal(await readFile(other, "utf8"), "kept");
});

/** The real record and the real command runner. Only the commands are invented. */
const PARTS = `
import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("setup", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
base, said = Path(sys.argv[2]), sys.argv[3]
class Machine(m.Host):
    setup = keys = library = runtime = base
    def identity(self): return {}
s = m.Setup(Machine(), {"hostname": "a.example"})
s.root.mkdir(exist_ok=True)
def command(text, status=0):
    return ["/usr/bin/python3", "-I", "-c", "import sys; sys.stderr.write(sys.argv[1]); print('out'); sys.exit(int(sys.argv[2]))", text, str(status)]
assert s.step("install", lambda: s.measured("receiver.py", command(said))[1]) == "out\\n"
assert s.measured("preflight.ts", command("", 1), allow=(0, 1)) == (1, "out\\n")
try:
    s.measured("failed.ts", command(said, 1))
except m.Stop as stop:
    print(stop.report["error"])
`;

test("a command's own parts are recorded with fixed names and numbers only", async t => {
  const base = await mkdtemp(join(tmpdir(), "timing-")), file = join(base, "a-example/timing-parts.jsonl");
  t.after(() => rm(base, { recursive: true, force: true }));
  const check = (phase: string, elapsed: string) => `{"event":"installed-artifact-verification","sourceHead":"${secret}","fileCount":3,"phase":"${phase}","at":1${elapsed}}`;
  const said = ['{"part":"hash_files","elapsedMs":12}', '{"part":"sync_stage","elapsedMs":3456}', check("start", ""),
    check("end", ',"elapsedMs":5910.591853,"filesVerified":3,"outcome":"verified"'),
    // Nothing else that a command prints may reach the file.
    `{"part":"${secret}","elapsedMs":1}`, `{"part":"extra","elapsedMs":1,"path":"${base}"}`, `warning at ${base}`, ""].join("\n");
  const setup = () => run("/usr/bin/python3", ["-I", "-B", "-c", PARTS, program, base, said]);
  const done = await setup();
  assert.deepEqual([done.stdout, done.stderr], ['{"step": "install"}\ncommand_failed\n', ""]);
  const text = await readFile(file, "utf8"), lines = text.trim().split("\n");
  for (const line of lines)
    assert.match(line, /^\{"step": (?:"install"|null), "command": "[a-z.]+", "part": "[a-z_]+", "monotonicMs": \d+, "elapsedMs": \d+\}$/);
  assert(!text.includes(secret) && !text.includes(base));
  const rows = lines.map(line => JSON.parse(line) as { step: string | null; command: string; part: string; elapsedMs: number });
  assert.deepEqual(rows.map(row => [row.step, row.command, row.part, row.part === "command" ? "measured" : row.elapsedMs]), [
    ["install", "receiver.py", "hash_files", 12], ["install", "receiver.py", "sync_stage", 3456],
    ["install", "receiver.py", "tree_check", 5910], ["install", "receiver.py", "command", "measured"],
    [null, "preflight.ts", "command", "measured"]]);
  assert.equal((await lstat(file)).mode & 0o7777, 0o600);
  // A lost file changes no result and no output. This is a new process, so the step runs again.
  await rm(file);
  await mkdir(file);
  assert.equal((await setup()).stderr, "");
});

/** A disk that loses a rename until its folder, or the whole filesystem, is synced. */
const DISK = `
import os
root, parts = base / "s/a-example", sys.modules["web2_host_setup_record"]
disk, replace, fsync, settle = {"new": None, "kept": None}, os.replace, os.fsync, parts.settle
def replaced(source, target):
    replace(source, target)
    if Path(target) == root / "steps.json": disk["new"] = json.loads(Path(target).read_bytes())
def synced(fd):
    fsync(fd)
    if os.path.samestat(os.fstat(fd), root.stat()): disk["kept"] = disk["new"]
def settled(path):
    settle(path)
    disk["kept"] = disk["new"]
os.replace, os.fsync, parts.settle = replaced, synced, settled
save, lost = Invented.save, []
def saved(self, name, result):
    save(self, name, result)
    if name not in (disk["kept"] or {}): lost.append(name)
    return result
Invented.save = saved
m.main(["choices", "--without-comments"], Machine())
print(json.dumps({"lost": lost, "kept": sorted(disk["kept"])}))
sys.exit(0)
`;

test("a power cut right after a step takes nothing from the record", async t => {
  const base = await mkdtemp(join(tmpdir(), "setup-cut-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", DRIVER.replace("sys.exit(", DISK + "sys.exit("), program, base, secret, "{}", "", "true"]);
  const { lost, kept } = JSON.parse(stdout.trim().split("\n").at(-1)!);
  assert.deepEqual(lost, []);
  for (const name of [...EARLY, ...LATE]) assert(kept.includes(name), name);
});
