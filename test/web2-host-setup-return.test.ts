import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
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
  await writeFile(join(opened, "copy-sha256"), copySha256 + "\n", { mode: 0o600 });
  const setup = async (returning: object, way: { terminal?: boolean; fail?: boolean | string; sourceHead?: string; reply?: object } = {}) => {
    await writeFile(choices, JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname: "a.example", serverIpv4: "203.0.113.10",
      features: [], serviceUser: "u", shipment: { directory: "/srv/x", sha256: "1".repeat(64) }, returning }));
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, io, json, sys
from contextlib import redirect_stdout
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
way, sent = json.loads(sys.argv[4]), []
class Checked(m.Setup):
    def node(self, script, *args, **options):
        fail = way.get("fail")
        if isinstance(fail, str): raise m.Stop("command_failed", command=script, exit=1, reason=fail)
        if fail: raise m.Stop("injected")
        sent.append([args[1], json.loads(Path(args[3]).read_text())]); return way.get("reply", {})
    def timing(self, *args): pass
class Machine(m.Host):
    setup = keys = library = Path(sys.argv[3])
    def interactive(self): return way.get("terminal", False)
    def ask(self, prompt): return "203.0.113.5"
    def own(self, path): pass
said = io.StringIO()
try:
    s = Checked(Machine(), m.load_choices(sys.argv[2]))
    s.recorded()
    s.state = s.root / "state"
    s.done["tools"] = "/tools/release"  # The step before it unpacked the release there.
    (s.root / "requests").mkdir(parents=True, exist_ok=True)
    if way.get("sourceHead"):
        s.inbox.mkdir(parents=True, exist_ok=True)
        (s.inbox / "release-build-manifest.json").write_text(json.dumps({"sourceHead": way["sourceHead"]}))
    with redirect_stdout(said):
        s.step("returned", lambda: s.placement(s.returned()))
    s.remove_opened()
    lines = [json.loads(line) for line in said.getvalue().splitlines() if line.strip()]
    print(json.dumps({"fixed": s.fixed["returning"], "sent": sent, "lines": lines}))
except m.Stop as stop: print(json.dumps(stop.report))`, program, choices, base, JSON.stringify(way)]);
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  };
  const good = { directory: opened, copySha256 };
  assert.deepEqual(await setup({ ...good, oldServer: "203.0.113.5" }), { error: "choices_fields_invalid" });
  assert.deepEqual(await setup({ ...good, rpcUrl: "https://rpc.example" }), { error: "choices_fields_invalid" });
  assert.deepEqual(await setup({ ...good, copySha256: "short" }), { error: "choices_sha256_invalid" });
  assert.deepEqual(await setup(good), { error: "return_needs_a_terminal" });
  await symlink(opened, join(base, "link"));
  assert.deepEqual(await setup({ ...good, directory: join(base, "link") }, { terminal: true }), { error: "return_folder_unsafe" });
  assert.deepEqual(await setup(good, { terminal: true, fail: true }), { error: "injected" });
  assert.deepEqual(await readdir(join(opened, "keys")), ["a"], "a failed step keeps the opened copy");
  const chainStopped = await setup(good, { terminal: true, fail: "community_return_chain_unreadable" });
  assert.equal(chainStopped.error, "return_chain_unreadable");
  assert.match(String(chainStopped.next), /6343.*opened copy was kept/);
  assert.deepEqual(await readdir(join(opened, "keys")), ["a"], "a silent chain provider keeps the opened copy");
  const damagedOther = await setup(good, {
    terminal: true,
    sourceHead: "4".repeat(40),
    reply: { otherRelease: { copy: null, copyState: "damaged" } },
  });
  assert.equal(damagedOther.error, "return_other_release");
  assert.equal(damagedOther.copyRelease, "damaged");
  assert.equal(damagedOther.thisRelease, "4".repeat(40));
  assert.deepEqual(await readdir(join(opened, "keys")), ["a"], "another release keeps the opened copy");
  const primary = await setup(good, { terminal: true, reply: { primary: { name: "site.hns-test" } } });
  assert.equal(primary.error, "hns_primary_trust_unavailable");
  assert.deepEqual(await readdir(join(opened, "keys")), ["a"], "a primary stays unplaced");
  const done = await setup(good, {
    terminal: true,
    sourceHead: "4".repeat(40),
    reply: { placed: 1, accounts: {}, names: {}, releaseWarning: { copyRelease: "missing", thisRelease: "4".repeat(40) } },
  });
  assert.equal(done.fixed, copySha256);
  assert.equal(done.sent[0][0], "return-place");
  assert.deepEqual([done.sent[0][1].opened, done.sent[0][1].oldServer, done.sent[0][1].copySha256,
    done.sent[0][1].migrationPlan, done.sent[0][1].sourceHead],
    [opened, "203.0.113.5", copySha256, "/tools/release/migration-plan.json", "4".repeat(40)]);
  assert.deepEqual(done.lines.find((row: { warning?: string }) => row.warning === "return_release_unknown"),
    { warning: "return_release_unknown", copyRelease: "missing", thisRelease: "4".repeat(40) });
  assert(!(await readdir(base)).includes("opened"));
});

async function resumeFixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "setup-resume-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const opened = join(base, "opened"), other = join(base, "other"), digest = "a".repeat(64);
  const deliver = async (directory: string, marker: string) => {
    await mkdir(directory, { mode: 0o700 });
    await writeFile(join(directory, "copy-sha256"), marker + "\n", { mode: 0o600 });
    await writeFile(join(directory, "payload"), "synthetic");
  };
  const resume = async (directory = opened, copySha256 = digest, interrupt: boolean | "private" = false) => {
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, os, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("setup", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
base = Path(sys.argv[2])
if sys.argv[5] == "interrupt":
    unlink = os.unlink
    def interrupt(path, *, dir_fd=None):
        unlink(path, dir_fd=dir_fd)
        if Path(path).name == "copy-sha256":
            parent = Path(f"/proc/self/fd/{dir_fd}").resolve() if dir_fd is not None else Path(path).parent
            (base / "stopped").write_text(str(parent))
            raise m.Stop("interrupted_inside_cleanup")
    os.unlink = interrupt
class Machine(m.Host):
    setup = keys = library = base
    def account(self, *args): pass
    def interactive(self): return True
    def ask(self, prompt): return "203.0.113.5"
    def own(self, path): pass
class Setup(m.Setup):
    def space(self): pass
    def together(self, *args): pass
    def place(self, *args): self.state = base
    def directory(self, *args): pass
    def node(self, *args, **kwargs):
        if "primary-trust" in args: return {"state": "challenge-only"}
        if private and json.loads(Path(args[4]).read_text()).get("checkPlacement"): return {"placementDigest": None}
        if "returned" in self.done: raise m.Stop("placed_twice")
        if private: return {"placed": 1, "accounts": {}, "names": {"hns": {"name": "a.example", "primary": {"tls": {"hnsHostname": "a.example"}}}}}
        return {"placed": 1, "accounts": {}, "names": {"hns": {"name": "site.hns-test"}}}
    def save(self, name, value):
        super().save(name, value)
        if name == "returned": raise m.Stop("interrupted_after_placement")
    def issuer(self): raise m.Stop("issuer_reached")
    # The next test covers the writer. Here it has already reserved its pair.
    def services(self): return "{}"
    def writer_here(self, services): return private
    def writer_ready(self): return {"paidOwner": "0x8"}
    def playback_pair(self): return {"serviceHash": "8"}
private = sys.argv[5] == "private"
s = Setup(Machine(), {"hostname": "a.example", "serverIpv4": "203.0.113.10", "hnsHostname": "site.hns-test",
    "features": [], "ports": {}, "drawingSender": False, "serviceUser": "u", "shipment": {"sha256": "1" * 64},
    "returning": {"directory": sys.argv[3], "copySha256": sys.argv[4]}})
(s.root / "requests").mkdir(parents=True, exist_ok=True)
s.done = {"verify": {}, "clear": True, "tools": str(base), "engine": {"daemonId": "ENGINE"}}
if private:
    del s.c["hnsHostname"]
    s.c.update(hostnameMode="hns-primary", features=["live"], services={})
try:
    s.recorded()
    s.steps()
except m.Stop as stop: print(stop.report["error"])
`, program, base, directory, copySha256, interrupt === "private" ? "private" : interrupt ? "interrupt" : "continue"]);
    return stdout.trim().split("\n").at(-1);
  };
  const interruptCleanup = async () => {
    await deliver(opened, digest);
    assert.equal(await resume(), "interrupted_after_placement");
    assert.equal(await resume(opened, digest, true), "interrupted_inside_cleanup");
    const stopped = await readFile(join(base, "stopped"), "utf8");
    assert(!(await readdir(stopped)).includes("copy-sha256"));
    return stopped;
  };
  return { base, opened, other, digest, deliver, resume, interruptCleanup };
}

// Refused here, the site could never finish, and every key of it would stay in the clear.
test("a resumed return with private Live goes on and removes the opened copy", async t => {
  const { base, opened, digest, deliver, resume } = await resumeFixture(t);
  await deliver(opened, digest);
  assert.equal(await resume(opened, digest, "private"), "interrupted_after_placement");
  assert.equal(await resume(opened, digest, "private"), "issuer_reached");
  assert(!(await readdir(base)).includes("opened"));
});

// Losing the marker during removal could strand a placed return or place it twice.
test("resumed setup finishes cleanup interrupted after unlinking the copy marker", async (t) => {
  const { interruptCleanup, resume } = await resumeFixture(t);
  const stopped = await interruptCleanup();
  assert.equal(await resume(), "issuer_reached");
  await assert.rejects(readdir(stopped), { code: "ENOENT" });
  assert.equal(await resume(), "issuer_reached");
});

// A new delivery or a replacement at the interrupted location must never be swept up with the old copy.
test("resumed setup keeps both trees when interrupted cleanup is ambiguous", async (t) => {
  const { opened, other, digest, deliver, resume, interruptCleanup } = await resumeFixture(t);
  const stopped = await interruptCleanup(), remaining = await readdir(stopped);
  await deliver(opened, "b".repeat(64));
  assert.equal(await resume(), "community_return_other_copy");
  assert.deepEqual((await readdir(opened)).sort(), ["copy-sha256", "payload"]);
  assert.deepEqual(await readdir(stopped), remaining);
  await rename(opened, other);
  await rename(stopped, other + "-original");
  await deliver(stopped, digest);
  assert.equal(await resume(), "community_return_other_copy");
  assert.deepEqual((await readdir(stopped)).sort(), ["copy-sha256", "payload"]);
  assert.deepEqual(await readdir(other + "-original"), remaining);
});

// A restart could delete a later delivery, accept a different path with the
// same digest, follow a linked marker or block after cleanup already finished.
test("resumed setup removes only the opened copy it placed", async (t) => {
  const { base, opened, other, digest, deliver, resume } = await resumeFixture(t);
  await deliver(opened, digest);
  assert.equal(await resume(), "interrupted_after_placement");
  assert.equal(await resume(), "issuer_reached");
  assert(!(await readdir(base)).includes("opened"));
  assert.equal(await resume(), "issuer_reached", "already cleaned up");
  await deliver(opened, "b".repeat(64));
  assert.deepEqual([await resume(), (await readdir(base)).includes("opened")], ["community_return_other_copy", true]);
  assert.deepEqual((await readdir(opened)).sort(), ["copy-sha256", "payload"]);
  assert.equal(await resume(opened, "b".repeat(64)), "choices_changed");
  await deliver(other, digest);
  assert.equal(await resume(other), "choices_changed");
  await rm(join(opened, "copy-sha256"));
  assert.equal(await resume(), "community_return_other_copy");
  await symlink(join(other, "copy-sha256"), join(opened, "copy-sha256"));
  assert.equal(await resume(), "community_return_other_copy");
  assert.deepEqual((await readdir(opened)).sort(), ["copy-sha256", "payload"]);
  assert.deepEqual((await readdir(other)).sort(), ["copy-sha256", "payload"]);
});

// Even before cleanup starts, a saved placement cannot identify a new delivery by digest alone.
test("resumed setup checks the original directory and its marker before cleanup", async (t) => {
  const { opened, other, digest, deliver, resume } = await resumeFixture(t);
  await deliver(opened, digest);
  assert.equal(await resume(), "interrupted_after_placement");
  await rename(opened, other);
  await deliver(opened, digest);
  assert.equal(await resume(), "community_return_other_copy");
  await rm(opened, { recursive: true });
  await rename(other, opened);
  await deliver(other, digest);
  const marker = join(opened, "copy-sha256");
  await rm(marker);
  assert.equal(await resume(), "community_return_other_copy");
  await symlink(join(other, "copy-sha256"), marker);
  assert.equal(await resume(), "community_return_other_copy");
  assert.deepEqual((await readdir(opened)).sort(), ["copy-sha256", "payload"]);
});

// Older records prove placement but cannot identify the directory to remove.
test("resumed setup with an older journal needs an absent directory", async (t) => {
  const { base, opened, other, digest, deliver, resume } = await resumeFixture(t);
  await deliver(opened, digest);
  assert.equal(await resume(), "interrupted_after_placement");
  const file = join(base, "a-example", "steps.json"), saved = JSON.parse(await readFile(file, "utf8"));
  const { placed, accounts, names, chosen, opened: choice } = saved.returned;
  saved.returned = { placed, accounts, names, chosen };
  await writeFile(file, JSON.stringify(saved));
  assert.equal(await resume(), "choices_changed");
  assert.deepEqual((await readdir(opened)).sort(), ["copy-sha256", "payload"]);
  await rename(opened, other);
  assert.equal(await resume(), "issuer_reached");
  saved.returned.opened = choice;
  await writeFile(file, JSON.stringify(saved));
  assert.equal(await resume(), "issuer_reached");
});

// Way to fail: somebody answers, the copy is placed, and only then setup stops for a writer that still reads the chain.
test("a return with Live looks at the storage writer before it asks or places anything", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "setup-return-"))), opened = join(base, "opened");
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(opened, { mode: 0o700 });
  await writeFile(join(base, "install-writer.py"), "", { mode: 0o644 });
  const go = async (live: object, status: string) => {
    const services = JSON.stringify({ live });
    await writeFile(join(base, "services.json"), services);
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base, status, calls = Path(sys.argv[2]), sys.argv[4], []
class Checked(m.Setup):
    def node(self, script, *args, **options): calls.append("place"); return {}
class Machine(m.Host):
    setup = keys = library = base
    writer = base / "install-writer.py"
    def interactive(self): return True
    def ask(self, prompt): calls.append("ask"); return "203.0.113.5"
    def own(self, path): pass
    def root(self, argv, **options):
        calls.append(argv[4]); return (0 if status == "ready" else 3), json.dumps({"status": status, "site": "a.example", "public": {}})
s = Checked(Machine(), {"hostname": "a.example", "serverIpv4": "203.0.113.10", "features": ["live"], **json.loads(sys.argv[3])})
(s.root / "requests").mkdir(parents=True, exist_ok=True)
s.state, s.done["tools"] = base, "/tools"
try: s.returned(); error = None
except m.Stop as stop: error = stop.report["error"]
print(json.dumps([error, calls]))`, program, base, JSON.stringify({ returning: { directory: opened, copySha256: "a".repeat(64) },
      services: { file: join(base, "services.json"), sha256: createHash("sha256").update(services).digest("hex") } }), status]);
    return JSON.parse(stdout) as unknown;
  };
  const here = { hostWallet: "0x9", gnosisRpcUrls: [] };
  assert.deepEqual(await go(here, "synchronizing"), ["live_writer_not_ready", ["--status"]]);
  assert.deepEqual(await go(here, "ready"), [null, ["--status", "ask", "place"]]);
  // A writer somewhere else is not on this server to be asked.
  assert.deepEqual(await go({ ...here, swarmNodeUrl: "https://writer.example" }, "synchronizing"), [null, ["ask", "place"]]);
});

// Ways to fail: the site comes back with other rules or limits and nobody is told; the refusal comes only after the
// copy is in place; a file that was named or changed later is not looked at; other spacing counts as another file;
// an older copy without the file can never come back; a dead address of an outside provider keeps the site away for
// good; a new deployment of the signing site does the same; another value passes in silence, or hides a change of something that was signed or stored.
test("a return takes only the services file of the lost site", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "setup-return-"))), opened = join(base, "opened");
  t.after(() => rm(base, { recursive: true, force: true }));
  const live = { hostWallet: "0x9", gnosisRpcUrls: ["https://one.example", "https://two.example"] };
  const signing = { origin: "https://sign.example", closureSha256: "0x1" };
  const lost = { signing, publisherMinimumWei: "100", speech: { daily: 5, monthly: 50 }, chainRpcUrl: "https://chain.example", live };
  const keep = async (folder: string) => {
    await mkdir(join(folder, "setup/requests"), { recursive: true, mode: 0o700 });
    await writeFile(join(folder, "setup/requests/services.json"), JSON.stringify(lost), { mode: 0o600 });
  };
  await mkdir(opened, { mode: 0o700 });
  const go = async (step: "returned" | "compose", services: string) => {
    await writeFile(join(base, "services.json"), services);
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, io, json, sys
from contextlib import redirect_stdout
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base, calls, said = Path(sys.argv[2]), [], io.StringIO()
class Checked(m.Setup):
    def node(self, script, *args, **options): calls.append("place"); return {}
    def facts(self): return {"features": []}
    def writer(self, text): raise m.Stop("goes_on")
class Machine(m.Host):
    setup = keys = library = base
    def interactive(self): return True
    def ask(self, prompt): calls.append("ask"); return "203.0.113.5"
    def own(self, path): pass
s = Checked(Machine(), {"hostname": "a.example", "serverIpv4": "203.0.113.10", "features": [], **json.loads(sys.argv[3])})
(s.root / "requests").mkdir(parents=True, exist_ok=True)
s.state, s.done["tools"] = base, "/tools"
report = {}
with redirect_stdout(said):
    try: getattr(s, sys.argv[4])()
    except m.Stop as stop: report = stop.report
print(json.dumps([report.get("error"), report.get("differs"), report.get("next"), calls, [json.loads(line)["warning"] for line in said.getvalue().splitlines()]]))`,
      program, base, JSON.stringify({ returning: { directory: opened, copySha256: "a".repeat(64) },
        services: { file: join(base, "services.json"), sha256: createHash("sha256").update(services).digest("hex") } }), step]);
    return JSON.parse(stdout) as [string | null, string[] | null, string | null, string[], string[]];
  };
  const same = JSON.stringify({ live, signing, chainRpcUrl: "https://chain.example", speech: { monthly: 50, daily: 5 }, publisherMinimumWei: "100" }, null, 2);
  const other = JSON.stringify({ ...lost, speech: { daily: 6, monthly: 50 }, rewards: {} });
  // A copy without the file is placed, and setup says before anybody signs that it could not compare.
  assert.deepEqual(await go("returned", other), [null, null, null, ["ask", "place"], []]);
  assert.deepEqual(await go("compose", other), ["goes_on", null, null, [], ["return_services_not_compared"]]);
  await keep(opened);
  await keep(join(base, "returned"));
  for (const text of [JSON.stringify(lost), same]) {
    assert.deepEqual(await go("returned", text), [null, null, null, ["ask", "place"], []]);
    assert.deepEqual(await go("compose", text), ["goes_on", null, null, [], []]);
  }
  const early = await go("returned", other);
  assert.deepEqual([early[0], early[1], early[3]], ["return_other_services", ["rewards", "speech"], []]);
  assert.match(early[2]!, /Nothing is in place yet.*opened copy was kept/);
  const late = await go("compose", other);
  assert.deepEqual([late[0], late[1], late[4]], ["return_other_services", ["rewards", "speech"], []]);
  assert.equal((await go("returned", "{"))[0], "return_other_services");
  // Another provider for Gnosis: the site comes back, and setup says so before anybody signs.
  const elsewhere = { ...live, gnosisRpcUrls: ["https://one.example", "https://three.example"] };
  const moved = JSON.stringify({ ...lost, live: elsewhere });
  assert.deepEqual(await go("returned", moved), [null, null, null, ["ask", "place"], []]);
  assert.deepEqual(await go("compose", moved), ["goes_on", null, null, [], ["return_services_values_changed"]]);
  // The signing site was deployed again since: its files have another hash, and the preflight checks the new one.
  const redeployed = JSON.stringify({ ...lost, signing: { ...signing, closureSha256: "0x2" } });
  assert.deepEqual(await go("returned", redeployed), [null, null, null, ["ask", "place"], []]);
  assert.deepEqual(await go("compose", redeployed), ["goes_on", null, null, [], ["return_services_values_changed"]]);
  // The chain's address is in what the owner signed, and the host's wallet is no address of a provider.
  for (const [section, change] of [["chainRpcUrl", { chainRpcUrl: "https://other.example" }],
    ["live", { live: { ...elsewhere, hostWallet: "0x8" } }]] as const) for (const step of ["returned", "compose"] as const) {
    const refused = await go(step, JSON.stringify({ ...lost, live: elsewhere, ...change }));
    assert.deepEqual([refused[0], refused[1], refused[3], refused[4]], ["return_other_services", [section], [], []]);
  }
});

// Ways to fail: the copy is placed before the new writer reserved its rights, and then setup can
// never make them; a power cut in between loses the pair; another pair is taken after it.
test("a return with private Live saves the new writer's pair before anything is placed", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "setup-return-"))), opened = join(base, "opened");
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(opened, { mode: 0o700 });
  await writeFile(join(base, "install-writer.py"), "", { mode: 0o644 });
  const services = JSON.stringify({ live: { hostWallet: "0x9", gnosisRpcUrls: [] } });
  await writeFile(join(base, "services.json"), services);
  const named = { services: { file: join(base, "services.json"), sha256: createHash("sha256").update(services).digest("hex") } };
  const go = async (choices: object, right: string, cut = false) => {
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base, right, cut, calls = Path(sys.argv[2]), sys.argv[4], sys.argv[5] == "true", []
class Checked(m.Setup):
    def node(self, script, *args, **options):
        saved = json.loads((self.root / "steps.json").read_text())["playback_pair"]["serviceHash"]
        calls.append(["place", saved, json.loads(Path(args[3]).read_text())["writer"]])
        if cut: raise m.Stop("cut")
        return {}
class Machine(m.Host):
    setup = keys = library = base
    writer = base / "install-writer.py"
    def interactive(self): return True
    def ask(self, prompt): calls.append("ask"); return "203.0.113.5"
    def own(self, path): pass
    def root(self, argv, **options):
        calls.append(argv[4])
        if argv[4] == "--status": return 0, json.dumps({"status": "ready", "site": "a.example", "public": {"paidOwner": "0x8"}})
        return 0, json.dumps({"site": argv[5], "serviceIP": argv[6], "serviceHash": right, "playbackHash": "9",
            **{k: k for k in ("writerHost", "gatewayHost", "paidOwner", "probeReference", "probeSha256")}})
s = Checked(Machine(), {"hostname": "a.example", "serverIpv4": "203.0.113.10", "hostnameMode": "hns-primary", "features": ["live"], **json.loads(sys.argv[3])})
(s.root / "requests").mkdir(parents=True, exist_ok=True)
if (s.root / "steps.json").exists(): s.done = json.loads((s.root / "steps.json").read_text())
s.state, s.done["tools"], s.done["engine"] = base, "/tools", {"daemonId": "ENGINE"}
try: s.returned(); error = None
except m.Stop as stop: error = stop.report["error"]
print(json.dumps([error, calls]))`, program, base, JSON.stringify({ returning: { directory: opened, copySha256: "a".repeat(64) }, ...choices }),
      right, String(cut)]);
    return JSON.parse(stdout) as unknown;
  };
  const asked = ["--status", "--reserve-playback", "ask", ["place", "8", { serviceHash: "8", paidOwner: "0x8" }]];
  assert.deepEqual(await go({}, "8"), ["hns_primary_live_refused", []], "without a services file nothing is asked");
  assert.deepEqual(await go(named, "8", true), ["cut", asked]);
  assert.deepEqual(await go(named, "7"), ["live_writer_admission_changed", ["--status", "--reserve-playback"]]);
  assert.deepEqual(await go(named, "8"), [null, asked]);
});

// Ways to fail: setup seems to have asked the old server when it could not; one typed address passes
// for a promise that nobody made; a refusal takes the opened copy; an ordinary site is asked more than before.
test("a primary that keeps its address asks for one more promise, and a refused machine keeps the opened copy", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "setup-return-"))), opened = join(base, "opened");
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(opened, { mode: 0o700 });
  await writeFile(join(opened, "copy-sha256"), "a".repeat(64) + "\n", { mode: 0o600 });
  const go = async (choices: object, answers: string[], refusal = "") => {
    const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base, answers, prompts, sent = Path(sys.argv[2]), json.loads(sys.argv[4]), [], []
class Checked(m.Setup):
    def node(self, script, *args, **options):
        sent.append(json.loads(Path(args[3]).read_text()).get("machine"))
        if sys.argv[5]: raise m.Stop("command_failed", command=script, exit=1, reason=sys.argv[5])
        return {}
class Machine(m.Host):
    setup = keys = library = base
    def interactive(self): return True
    def ask(self, prompt): prompts.append(prompt); return answers[len(prompts) - 1]
    def own(self, path): pass
s = Checked(Machine(), {"hostname": "a.example", "serverIpv4": "203.0.113.10", "features": [], **json.loads(sys.argv[3])})
(s.root / "requests").mkdir(parents=True, exist_ok=True)
s.state, s.done["tools"], s.done["engine"] = base, "/tools", {"daemonId": "ENGINE"}
try: s.returned(); report = {}
except m.Stop as stop: report = stop.report
print(json.dumps({"error": report.get("error"), "next": report.get("next"), "prompts": prompts, "sent": sent}))`, program, base,
      JSON.stringify({ returning: { directory: opened, copySha256: "a".repeat(64) }, ...choices }), JSON.stringify(answers), refusal]);
    return JSON.parse(stdout) as { error: string | null; next: string | null; prompts: string[]; sent: unknown[] };
  };
  const primary = { hostnameMode: "hns-primary" }, same = "203.0.113.10", machine = { daemonId: "ENGINE", installationId: "a-example" };
  const unsure = await go(primary, [same, "yes"]);
  assert.deepEqual([unsure.error, unsure.prompts.length, unsure.sent], ["return_not_confirmed", 2, []]);
  assert.match(unsure.prompts[1]!, /cannot ask the old server.*erased or gone.*will not come back/s);
  assert.match(unsure.next!, /Nothing is in place yet.*opened copy was kept/);
  const sure = await go(primary, [same, "It is gone"]);
  assert.deepEqual([sure.error, sure.prompts.length, sure.sent], [null, 2, [machine]]);
  const moved = await go(primary, ["203.0.113.5"]);
  assert.deepEqual([moved.error, moved.prompts.length, moved.sent], [null, 1, [machine]]);
  const ordinary = await go({}, [same]);
  assert.deepEqual([ordinary.error, ordinary.prompts.length, ordinary.sent], [null, 1, [null]]);
  const refused = await go(primary, ["203.0.113.5"], "community_return_other_machine");
  assert.equal(refused.error, "community_return_other_machine");
  assert.match(refused.next!, /Nothing was placed.*opened copy was kept/);
  assert.deepEqual(await readdir(opened), ["copy-sha256"]);
});

/** One step of the shipped program, with the answers of the release's checks invented. */
async function step(t: { after(done: () => Promise<void>): void }, code: string, input: object) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "setup-return-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
given = json.loads(sys.argv[3])
class Checked(m.Setup):
    def docker_held(self): pass
    def writers(self): pass
    def node(self, script, *args, **options):
        refusals = given["refusals"] if "provisioning" in script else []
        return 0, json.dumps({"ok": not refusals, "refusals": refusals})
class Machine(m.Host):
    setup = keys = library = Path(sys.argv[2])
s = Checked(Machine(), {"hostname": "a.example", "serverIpv4": "203.0.113.10", "serviceUser": "u", "features": [], "drawingSender": False,
    "ports": {"front": 1, "inner": 2, "upstream": 3}, **given["choices"]})
s.host = Path(sys.argv[2])
try:
    ${code}
except m.Stop as stop: print(json.dumps(stop.report))`, program, base, JSON.stringify(input)]);
  return stdout.trim().split("\n").map((line) => JSON.parse(line));
}
const returning = { returning: { copySha256: "a".repeat(64) } };

// Ways to fail: a registered community cannot come back because the service that
// registered it is gone; nobody is told that it is; a first setup goes on without it;
// a return goes on without another service, or with a services file that names none; a community
// with a Handshake address is told that it can open without the registrar, who must approve this server.
test("only a return goes on without the registration service, and says so", async (t) => {
  const refused = (check: string, status: string) => ({ check, status });
  const preflight = (choices: object, ...refusals: object[]) => step(t, "print(json.dumps(s.preflight()))", { choices, refusals });
  const storage = refused("storage_provider", "REFUSE_MISSING_EVIDENCE");
  for (const status of ["REFUSE_UNREACHABLE", "REFUSE_MISMATCH"]) {
    const gone = refused("endpoint_reachability", status);
    const [said, done] = await preflight(returning, storage, gone);
    assert.deepEqual([said.status, done], ["registration_service_silent", true]);
    assert.match(said.next, /comes back without it/);
    const [primary, goesOn] = await preflight({ ...returning, hostnameMode: "hns-primary" }, storage, gone);
    assert.deepEqual([primary.status, goesOn], ["registration_service_silent", true]);
    assert.match(primary.next, /only after the registrar has approved this server/);
    assert.doesNotMatch(primary.next, /comes back without it/);
    assert.deepEqual(await preflight({}, storage, gone), [{ error: "preflight_refused", refusals: [gone] }]);
  }
  const unnamed = refused("endpoint_reachability", "REFUSE_MISSING_EVIDENCE"), signing = refused("signing_helper", "REFUSE_UNREACHABLE");
  for (const other of [unnamed, signing])
    assert.deepEqual(await preflight(returning, storage, other), [{ error: "preflight_refused", refusals: [other] }]);
  assert.deepEqual(await preflight(returning, storage), [true]);
});

// Ways to fail: what the copy says of raised speech units, or of the values that lessons
// and takes name, does not reach the policy; a site without them gets other files than before.
test("the raised speech units and the learning values of the copy go into what setup composes", async (t) => {
  const facts = async (returned: object) => (await step(t, `s.state = s.release = s.run_dir = Path("/x"); s.units, s.name = {}, "n"
    s.done = {"verify": {"plans": "/p"}, "caddy": "/c", "tools": "/t", "engine": {"daemonId": "d"}, "measure": {"network": "n", "config": {}},
        "identities": {}, "returned": given["returned"]}
    print(json.dumps(s.facts()))`, { choices: returning, returned }))[0];
  const names = { hns: null, ens: null }, speechUnits = { speechDailyUnits: 90, speechMemberDailyUnits: 9 };
  assert.deepEqual((await facts({ names, speechUnits })).speechUnits, speechUnits);
  const learning = { releaseHash: "0x" + "7".repeat(64), window: { quoteValidFrom: 1, quoteValidUntil: 2, cutoff: 2 } };
  assert.deepEqual((await facts({ names, learning })).learning, learning);
  const plain = await facts({ names });
  assert(!("speechUnits" in plain) && !("learning" in plain));
});

// Ways to fail: a return stops although the money arrives; it goes on without it; the owner is not
// told where, on which chain and how much; one failed read ends the wait; a first setup waits too.
test("a return that is short of money says what is missing and goes on once it is there", async (t) => {
  const address = "0x" + "a".repeat(40), minimumWei = "100000000000000";
  const row = (balanceWei: string) => [{ name: "publisher", address, minimumWei, chainId: 6343, balanceWei, funded: BigInt(balanceWei) >= BigInt(minimumWei) }];
  // An answer of null is a failed read. The last answer stays. The clock is invented, the waiting is the program's.
  const funded = (choices: object, ...answers: unknown[]) => step(t, `import time
    clock = [0]
    time.monotonic, time.sleep = lambda: clock[0], lambda seconds: clock.__setitem__(0, clock[0] + seconds)
    def node(script, *args, **options):
        answer = given["answers"].pop(0) if len(given["answers"]) > 1 else given["answers"][0]
        if answer is None: raise m.Stop("command_failed")
        return answer
    s.node = node
    print(json.dumps({"rows": s.funded(), "waited": clock[0]}))`, { choices, answers });
  const [said, done, ...more] = await funded(returning, row("40000000000000"), null, row("40000000000000"), row(minimumWei));
  assert.deepEqual([said.status, said.address, said.chainId, said.missingWei], ["awaiting_funding", address, 6343, "60000000000000"]);
  assert(said.next.includes(`Send at least 0.00006 test ETH on chain 6343 to ${address}.`) && said.next.includes("goes on by itself"));
  assert.deepEqual([done, more], [{ rows: row(minimumWei), waited: 90 }, []]);
  assert.deepEqual(await funded(returning, row(minimumWei)), [{ rows: row(minimumWei), waited: 0 }]);
  const last = (await funded(returning, row("0"))).at(-1);
  assert.deepEqual([last.status, last.missingWei], ["awaiting_funding", minimumWei]);
  assert(last.next.endsWith("Then run the same command again."));
  assert.deepEqual(await funded({}, row("0")), [{ status: "awaiting_funding", accounts: row("0") }]);
});
