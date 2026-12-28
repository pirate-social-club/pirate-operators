// Two setups on one machine can name the same state folder, because a release
// fixes its path. Ways this can fail:
// 1. A setup that stopped after `clear` continues in a folder that another took.
// 2. Two setups that both saw an empty folder both take it.
// 3. A missing, damaged or linked marker counts as permission.
// 4. An interrupted or approved setup can no longer continue in its own folder.
// 5. A host from before the marker is locked out, or adopts someone else's folder.
// 6. Stopping the attended session of such a host needs a write, so a full disk prevents it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { promisify } from "node:util";

import { shipmentRoot } from "./fixtures/web2-shipment-root.ts";

// Hosted shards start as root. Run the setup and its permission checks under
// the checkout account so a read-only directory really refuses writes.
const ordinaryRoot = process.getuid!() === 0 ? shipmentRoot() : undefined;
if (ordinaryRoot) after(() => rm(ordinaryRoot, { recursive: true, force: true }));

const run = promisify(execFile);
const program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");
const MARKER = "installation-owner.json";

/** The real order, record, `clear`, folders and ownership checks. The other steps
 * are invented, and `identities` makes one authority file as the real one does. */
const DRIVER = `
import hashlib, importlib.util, json, os, sys, time
from pathlib import Path
spec = importlib.util.spec_from_file_location("setup", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
base, hostname, fail, race = Path(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5] == "true"
class Machine(m.Host):
    setup, keys, library, runtime, tmpfiles, roots = base / "s", base / "k", base / "lib", base / "run", base / "tmpfiles", ()
    updates = type(m.Host.updates)(base / "system")
    def check(self): self.tmpfiles.mkdir(exist_ok=True)
    def account(self, name, home): pass
    def own(self, path): pass
    def identity(self): return {}
    def port_free(self, port): return True
    def root(self, argv, **options):
        if argv[0] == self.docker: return 0, ""  # No containers.
        if fail == "tmpfiles": raise m.Stop("injected_failure")
        return 0, "ActiveState=inactive\\n" if "show" in argv else "inactive\\n"
def work(name, value):
    def action(self, *args):
        if name == fail: raise m.Stop("injected_failure")
        return value
    return action
class Invented(m.Setup):
    def space(self): pass  # The invented shipment has no sizes.
    def compose(self): return {}
    def recognition(self): pass
    def preflight(self): pass
    def attend(self): pass
    def check(self): pass
    def folders(self):
        if fail == "folders": raise m.Stop("injected_failure")
        return super().folders()
    def claim(self):
        if race:  # Both setups have seen an empty folder before either takes it.
            (base / ("ready-" + self.id)).touch()
            deadline = time.monotonic() + 20
            while len(list(base.glob("ready-*"))) < 2:
                if time.monotonic() > deadline: raise m.Stop("race_partner_missing")
                time.sleep(0.001)
        super().claim()
    def identities(self):
        authority = self.state / "inputs/upstream-ca.crt"
        authority.write_text("authority of " + self.id)
        return {"identities": {"upstreamCaSha256": hashlib.sha256(authority.read_bytes()).hexdigest()}}
values = {"verify": {"release": str(base / "release"), "plans": str(base / "state/plans")}}
for name, method in {**{n: n for n in ("shipment", "engine", "caddy", "verify", "tools", "image", "issuer", "measure", "prepare", "review",
        "temporary_agent", "provisioned", "credential", "ready")}, "install": "layout", "signed": "sign", "agent_unit": "agent",
        "units": "install_units"}.items():
    setattr(Invented, method, work(name, values.get(name, True)))
Invented.discussion = lambda self: None  # The services file is invented too.
m.Setup = Invented
m.load_choices = lambda path: {"hostname": hostname, "serverIpv4": "203.0.113.10", "features": [], "drawingSender": False, "services": {},
    "serviceUser": "pirate", "ports": {"front": 1, "inner": 2, "upstream": 3}, "shipment": {"sha256": "0" * 64}}
sys.exit(m.main(["choices", *(sys.argv[6:] or ["--without-comments"])], Machine()))
`;

async function machine(t: TestContext) {
  const base = await mkdtemp(join(ordinaryRoot ?? tmpdir(), "owner-")), state = join(base, "state"), marker = join(state, MARKER);
  t.after(() => rm(base, { recursive: true, force: true }));
  const start = async (hostname: string, fail: string, race: boolean, more: string[]) => {
    const done = await run("/usr/bin/python3", ["-I", "-B", "-c", DRIVER, program, base, hostname, fail, String(race), ...more])
      .then(o => ({ ...o, code: 0 }), (e: { stdout: string; stderr: string; code: number }) => e);
    return { code: done.code, error: done.stderr ? JSON.parse(done.stderr) : undefined,
      steps: done.stdout.split("\n").filter(Boolean).map(row => JSON.parse(row).step as string) };
  };
  const setup = (hostname: string, fail = "", ...more: string[]) => start(hostname, fail, false, more);
  const journal = (hostname: string) => join(base, "s", hostname.replaceAll(".", "-"), "steps.json");
  const record = async (hostname: string) => JSON.parse(await readFile(journal(hostname), "utf8"));
  /** Every path in the state folder with its inode, mode, times and bytes. */
  const contents = async (except = "") => {
    const rows: Record<string, unknown> = {};
    for (const name of (await readdir(state, { recursive: true })).sort()) {
      if (name === except) continue;
      const info = await lstat(join(state, name));
      rows[name] = [info.ino, info.mode, info.mtimeMs, info.isFile() ? await readFile(join(state, name), "utf8") : ""];
    }
    return rows;
  };
  /** As a setup from before the marker left it. */
  const before = async (hostname: string) => {
    await rm(marker, { force: true });
    await writeFile(journal(hostname), JSON.stringify({ ...await record(hostname), folders: true }), { mode: 0o600 });
  };
  const refused = async (hostname: string, error: string, ...more: string[]) => {
    const was = await contents(), saved = await readFile(journal(hostname), "utf8");
    const done = await setup(hostname, "", ...more);
    assert.deepEqual([done.code, done.error, done.steps], [1, { error, path: state }, []]);
    assert.deepEqual(await contents(), was);
    assert.equal(await readFile(journal(hostname), "utf8"), saved);
  };
  return { base, state, marker, start, setup, journal, record, contents, before, refused };
}
const A = "a.example", B = "b.example";
const finished = { code: 0, error: undefined };
const outcome = ({ code, error }: { code: number; error?: unknown }) => ({ code, error });

test("a setup that stopped after `clear` never enters the state folder that another setup took since", async t => {
  const { state, marker, setup, record, refused } = await machine(t);
  assert.deepEqual((await setup(A, "folders")).error, { error: "injected_failure" });
  const stopped = await record(A);
  assert("clear" in stopped && !("folders" in stopped));
  await assert.rejects(lstat(state), { code: "ENOENT" });

  assert.deepEqual(outcome(await setup(B)), finished);
  assert.equal(JSON.parse(await readFile(marker, "utf8")).installationId, "b-example");
  const info = await lstat(marker);
  assert(info.isFile() && info.nlink === 1 && info.uid === process.getuid!());
  assert.equal(info.mode & 0o7777, 0o600);

  await refused(A, "state_owner_mismatch");
  // The attended unit has one name per machine, so this could stop B's session.
  await refused(A, "state_owner_mismatch", "--stop-attended");
  assert.deepEqual(outcome(await setup(B)), finished);
  // A setup without any record is refused too.
  assert.deepEqual((await setup("c.example")).error, { error: "state_owner_mismatch", path: state });
});

test("of two setups that both saw an empty state folder, exactly one takes it", async t => {
  for (let round = 0; round < 5; round++) {
    const { state, marker, start, setup, contents, refused } = await machine(t);
    await mkdir(state, { mode: 0o700 });
    for (const name of [A, B]) assert.deepEqual((await setup(name, "folders")).error, { error: "injected_failure" });
    const ran = await Promise.all([A, B].map(async name => ({ name, ...await start(name, "", true, []) })));
    const [won, lost] = ran[0]!.code === 0 ? [ran[0]!, ran[1]!] : [ran[1]!, ran[0]!];
    assert.deepEqual([won.code, lost.code, lost.error], [0, 1, { error: "state_owner_mismatch", path: state }]);
    assert.equal(JSON.parse(await readFile(marker, "utf8")).installationId, won.name.replace(".", "-"));
    // No unfinished file stays beside the marker.
    assert.deepEqual(Object.keys(await contents()).filter(name => name.startsWith(".")), []);
    await refused(lost.name, "state_owner_mismatch");
    assert.deepEqual(outcome(await setup(won.name)), finished);
  }
});

test("the same installation continues after any stop, and a finished one repeats without a change", async t => {
  for (const stop of ["folders", "tmpfiles", "image", "issuer", "provisioned", "ready"]) {
    const { setup, record, contents } = await machine(t);
    assert.deepEqual((await setup(A, stop)).error, { error: "injected_failure" }, stop);
    assert.deepEqual(outcome(await setup(A)), finished, stop);
    const was = [await contents(), await record(A)];
    assert.deepEqual(await setup(A), { ...finished, steps: [] }, stop);
    assert.deepEqual([await contents(), await record(A)], was, stop);
  }
});

test("a missing, damaged, shared or linked marker is refused and left as it is", async t => {
  const { base, state, marker, setup, journal, record, refused } = await machine(t);
  assert.deepEqual(outcome(await setup(A)), finished);
  const good = await readFile(marker, "utf8"), kept = join(base, "kept");
  await rename(marker, kept);
  await refused(A, "state_owner_missing");
  const put = (text: string) => () => writeFile(marker, text, { mode: 0o600 });
  const row = JSON.parse(good);
  const damage: Record<string, () => Promise<unknown>> = {
    empty: put(""), cut: put(good.slice(0, -4)), bytes: put("\u0000"), list: put("[]"), long: put(good + " ".repeat(512)),
    schema: put(JSON.stringify({ ...row, schema: "other/1" })), extra: put(JSON.stringify({ ...row, more: 1 })),
    type: put(JSON.stringify({ ...row, installationId: 7 })),
    symlink: () => symlink(kept, marker), hardlink: () => link(kept, marker), folder: () => mkdir(marker),
    pipe: () => run("/usr/bin/mkfifo", ["-m", "600", marker]),
    mode: async () => { await put(good)(); await chmod(marker, 0o644); },
  };
  for (const [name, make] of Object.entries(damage)) {
    await make();
    await t.test(name, () => refused(A, "state_owner_invalid"));
    await rm(marker, { recursive: true });
  }
  // `clear` is done, but nothing says who filled the folder afterwards.
  const { folders: _, ...cleared } = await record(A);
  await writeFile(journal(A), JSON.stringify(cleared), { mode: 0o600 });
  await refused(A, "state_owner_missing");
  // Without a record, `clear` still refuses any folder that is not empty.
  assert.deepEqual((await setup(B)).error, { error: "state_directory_not_empty", path: state });
  await rename(kept, marker);
  assert.deepEqual(outcome(await setup(A)), finished);
});

test("an installation from before the marker continues and gets one, only in the folder that holds its own authority", async t => {
  const { state, marker, setup, record, contents, before, refused } = await machine(t);
  assert.deepEqual(outcome(await setup(A)), finished);
  await before(A);
  const was = await contents(), { folders, ...others } = await record(A);
  assert.equal(folders, true);
  assert.deepEqual(await setup(A), { ...finished, steps: [] });
  assert.equal(JSON.parse(await readFile(marker, "utf8")).installationId, "a-example");
  // Nothing that was approved or provisioned changed.
  assert.deepEqual(await contents(MARKER), was);
  const { folders: after, ...same } = await record(A);
  assert.deepEqual([same, after], [others, { stateOwner: MARKER }]);
  // The marker is required from then on.
  await rm(marker);
  await refused(A, "state_owner_missing");

  // The folder was replaced by another old installation. Its owner is not guessed.
  await rm(state, { recursive: true });
  assert.deepEqual(outcome(await setup(B)), finished);
  await before(B);
  await before(A);
  await refused(A, "state_owner_missing");
  await refused(A, "state_owner_missing", "--stop-attended");
  assert.deepEqual(outcome(await setup(B)), finished);
  await refused(A, "state_owner_mismatch");
});

test("an old setup that stopped before it made its authority is refused, because nothing proves the folder", async t => {
  const { setup, before, refused } = await machine(t);
  assert.deepEqual((await setup(A, "issuer")).error, { error: "injected_failure" });
  await before(A);
  await refused(A, "state_owner_missing");
});

test("stopping the attended session of an installation from before the marker writes nothing", async t => {
  const { state, marker, setup, journal, contents, before } = await machine(t);
  assert.deepEqual(outcome(await setup(A)), finished);
  await before(A);
  const was = await contents(), saved = await readFile(journal(A), "utf8");
  const unchanged = async () => {
    assert.deepEqual(await contents(), was);
    assert.equal(await readFile(journal(A), "utf8"), saved);
    await assert.rejects(lstat(marker), { code: "ENOENT" });
  };
  await chmod(state, 0o500);
  try {
    // An ordinary run has to write the marker, so it shows that no write is possible.
    assert.deepEqual((await setup(A)).error, { error: "setup_failed", type: "PermissionError" });
    await unchanged();
    assert.deepEqual(outcome(await setup(A, "", "--stop-attended")), finished);
    await unchanged();
  } finally {
    await chmod(state, 0o700);
  }
  // A stop does not write where it could, either. The next ordinary run does.
  assert.deepEqual(outcome(await setup(A, "", "--stop-attended")), finished);
  await unchanged();
  assert.deepEqual(outcome(await setup(A)), finished);
  assert.equal(JSON.parse(await readFile(marker, "utf8")).installationId, "a-example");
});
