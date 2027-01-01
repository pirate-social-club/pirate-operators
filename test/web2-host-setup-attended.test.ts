import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { appendFile, chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { runtimeAssets } from "../harness/linux-full-target/vps-inputs.ts";
import { hash } from "../deploy/linux/backend-state.ts";

const run = promisify(execFile);
const linux = join(import.meta.dirname, "../deploy/linux"), program = join(linux, "web2-host-setup-cli.py");
const code = "A".repeat(43), unit = "pirate-web2-attended.service";

/** A host whose earlier steps are recorded as finished. */
async function host(t: TestContext) {
  const base = await mkdtemp(join(tmpdir(), "attended-"));
  const pid = () => readFile(join(base, "pid"), "utf8").then(Number, () => 0);
  t.after(async () => {
    const left = await pid();
    try { if (left) process.kill(left, "SIGKILL"); } catch { /* It has ended. */ }
    await rm(base, { recursive: true, force: true });
  });
  const site = join(base, "s/a-example"), state = join(base, "state"), choices = join(base, "choices.json");
  for (const path of [site, join(state, "control"), join(state, "inputs")]) await mkdir(path, { recursive: true, mode: 0o755 });
  // Model the recorded setup directory even if the test runner uses umask 077.
  await chmod(site, 0o755);
  await writeFile(choices, JSON.stringify({ schema: "pirate.web2-host-setup/1", hostname: "a.example", serverIpv4: "203.0.113.10",
    shipment: { directory: base, sha256: "0".repeat(64) }, features: [], serviceUser: "pirate" }));
  await writeFile(join(site, "steps.json"), JSON.stringify({ verify: { release: join(base, "release"), plans: join(state, "plans") },
    engine: { gid: 990 }, credential: { ref: "service-auth" }, provisioned: { installation: join(state, "service/web2-local-installation.json") },
    units: true }));
  const args = (way: string, more: string[]) => ["-I", "-B", join(import.meta.dirname, "fixtures/web2-attended-host.py"), base, program, way, choices, ...more];
  const setup = async (way = "clean", ...more: string[]) => {
    const done = await run("/usr/bin/python3", args(way, more)).then(o => ({ ...o, code: 0 }),
      (e: { stdout: string; stderr: string; code: number }) => e);
    assert(!(done.stdout + done.stderr).includes(code), "code in output");
    const rows = done.stdout.trim().split("\n").filter(Boolean).map(row => JSON.parse(row));
    return { code: done.code, rows, last: rows.at(-1), error: done.stderr ? JSON.parse(done.stderr) : undefined };
  };
  const commands = async (name: string) => (await readFile(join(base, "commands.jsonl"), "utf8")).trim().split("\n")
    .map(row => JSON.parse(row) as string[]).filter(row => row[0] === "/usr/bin/" + name);
  return { base, site, state, args, setup, commands, pid };
}
/** The two sockets that a release leaves behind when it stops. */
const staying = ["community-dance-renderer.sock", "community-telegram.sock"];
/** Bind a Unix socket. `dead` has no process, `live` listens and `full` listens with no room for another connection. */
async function bind(t: TestContext, folder: string, name: string, way: "dead" | "live" | "full") {
  const child = spawn("/usr/bin/python3", ["-I", "-c", `
import os, socket, sys, time
folder, name, way = sys.argv[1:]
os.chdir(folder)
s = socket.socket(socket.AF_UNIX)
s.bind(name)
if way != "dead":
    s.listen(0 if way == "full" else 8)
    if way == "full":
        waiting = socket.socket(socket.AF_UNIX)
        waiting.connect(name)
    print("ready", flush=True)
    while True: time.sleep(1)
`, folder, name, way], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { child.kill("SIGKILL"); });
  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    if (way !== "dead") child.stdout.once("data", () => resolve());
    child.on("close", status => status === 0 ? resolve() : reject(new Error(`bind ${name} ended with ${status}`)));
  });
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("the setup program pins each of its parts and runs none of them when one changed", async t => {
  const text = await readFile(program, "utf8"), pins = Object.fromEntries([...text.matchAll(/^ {4}"([a-z]+|first_run)": "([0-9a-f]{64})",$/gm)].map(m => [m[1], m[2]]));
  const actual: Record<string, string> = {};
  for (const name of await readdir(join(linux, "web2-host-setup"))) {
    assert.match(name, /^(?:[a-z]+|first_run)\.py$/);
    assert(runtimeAssets.includes("deploy/linux/web2-host-setup/" + name), name);
    actual[name.slice(0, -3)] = hash(await readFile(join(linux, "web2-host-setup", name)));
  }
  assert.deepEqual(pins, actual, "copy the actual digests into PARTS in web2-host-setup-cli.py");
  const units = await readFile(join(linux, "web2-host-setup/units.py"), "utf8");
  assert.equal(/^OPEN_SHA256 = "([0-9a-f]{64})"$/m.exec(units)?.[1], hash(await readFile(join(linux, "web2-upgrade-host/open.py"))),
    "copy the actual digest of web2-upgrade-host/open.py into units.py, and then that of units.py into PARTS");

  const base = await mkdtemp(join(tmpdir(), "parts-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  await cp(program, join(base, "web2-host-setup-cli.py"));
  await cp(join(linux, "web2-host-setup"), join(base, "web2-host-setup"), { recursive: true });
  const copy = () => run("/usr/bin/python3", ["-I", "-B", join(base, "web2-host-setup-cli.py")], { cwd: base });
  await assert.rejects(copy(), /usage: web2-host-setup-cli.py/);
  // The first part would run first, and the last one is the one that changed.
  const mark = join(base, "ran");
  await appendFile(join(base, "web2-host-setup/attended.py"), `\nopen(${JSON.stringify(mark)}, "w")\n`);
  await assert.rejects(copy(), { code: 1, stdout: "", stderr: '{"error": "setup_part_changed", "part": "attended"}\n' });
  await assert.rejects(lstat(mark), { code: "ENOENT" });
  await rm(join(base, "web2-host-setup/base.py"));
  await assert.rejects(copy(), { stderr: '{"error": "setup_part_changed", "part": "base"}\n' });
});

test("the attended service starts without a terminal and writes its code only to a new private file", async t => {
  const { base, site, state, setup, commands, pid } = await host(t);
  const first = await setup();
  assert.equal(first.code, 0, JSON.stringify(first.error));
  assert.deepEqual(first.rows.map(row => row.status), ["attended_wizard_starting", "attended_wizard_ready"]);
  const { output } = first.last;
  const [argv] = await commands("systemd-run");
  const command = argv!.indexOf(join(base, "release/toolchain/node"));
  assert.deepEqual(argv!.slice(1, command), ["--service-type=exec", "--unit=" + unit, "--uid=pirate",
    "--property=SupplementaryGroups=990", "--property=UMask=0077", "--property=LimitCORE=0", "--property=LimitNOFILE=65536",
    "--property=KillMode=control-group", "--property=SendSIGKILL=yes", "--property=TimeoutStopSec=90", "--property=StandardInput=null",
    "--property=StandardOutput=file:" + output, "--property=StandardError=journal",
    "--property=AmbientCapabilities=CAP_NET_BIND_SERVICE", "--property=CapabilityBoundingSet=CAP_NET_BIND_SERVICE",
    "--setenv=HOME=" + state, "--setenv=PATH=/usr/bin:/bin", "--setenv=PIRATE_WEB2_ATTENDED=1"]);
  assert.equal(argv!.at(-1), join(state, "service/web2-local-installation.json"));
  const permanent = await run("/usr/bin/python3", ["-I", "-B", "-c", `
import sys
sys.path.insert(0, sys.argv[1])
from units import web_unit
print(web_unit("a-example", "pirate", "/release", "/state/service.json", "990", "site-run"))`,
    join(linux, "web2-upgrade-host")]);
  const limits = (lines: string[]) => lines.filter(line => line.startsWith("LimitNOFILE="));
  assert.deepEqual(limits(permanent.stdout.split("\n")), limits(argv!.map(arg => arg.replace(/^--property=/, ""))));

  // Exactly what the service requires before it writes a renewed code.
  const info = await lstat(output);
  assert(info.isFile() && info.uid === process.getuid!() && info.nlink === 1);
  assert.equal(info.mode & 0o7777, 0o600);
  const folder = await lstat(join(site, "attended"));
  assert(folder.isDirectory() && folder.uid === process.getuid!());
  assert.equal(folder.mode & 0o7777, 0o700);
  assert(!(await readFile(join(site, "steps.json"), "utf8")).includes(code));

  // A later run finds the same session. A renewed code on the last line counts.
  const running = await pid();
  await appendFile(output, `Private pairing code (expires 2026-12-22T03:30:00.000Z): ${code}\n`);
  const again = await setup();
  assert.deepEqual([again.code, again.rows], [0, [{ status: "attended_wizard_ready", unit, output }]]);
  assert.equal((await commands("systemd-run")).length, 1);
  assert.equal(await pid(), running);
  await rm(output);
  assert.deepEqual((await setup()).error, { error: "attended_output_missing", unit });
});

test("an attended folder that another account can enter is refused before anything starts", async t => {
  const { site, setup, commands } = await host(t), folder = join(site, "attended");
  await mkdir(folder);
  await chmod(folder, 0o755);
  assert.deepEqual((await setup()).error, { error: "directory_unsafe", path: folder });
  assert.deepEqual(await commands("systemd-run"), []);
});

test("setup accepts Caddy only as a regular file with the pinned digest", async t => {
  const base = await mkdtemp(join(tmpdir(), "caddy-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const body = "an invented program", good = join(base, "good"), other = join(base, "other"), link = join(base, "link"), pipe = join(base, "pipe");
  await writeFile(good, body);
  await writeFile(other, body + " with a change");
  await symlink(good, link);
  await run("/usr/bin/mkfifo", [pipe]);
  const script = `
import importlib.util, json, os, sys
from pathlib import Path
os.umask(0o077)
spec = importlib.util.spec_from_file_location("setup", sys.argv[1])
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)
release = sys.modules["web2_host_setup_release"]
release.CADDY = sys.argv[4]
site = release.ReleaseSteps.__new__(release.ReleaseSteps)
site.h, site.c, site.root, site.library = setup.Host(), {"caddy": sys.argv[2]}, Path(sys.argv[3]), Path(sys.argv[3]) / "library" / "site"
try:
    print(json.dumps({"installed": site.caddy()}))
except setup.Stop as stop:
    print(json.dumps(stop.report))
`;
  const install = async (source: string) => JSON.parse((await run("/usr/bin/python3",
    ["-I", "-B", "-c", script, program, source, base, hash(Buffer.from(body))], { timeout: 10_000 })).stdout);
  const target = join(base, "library/site/caddy");
  for (const source of [link, pipe, base, join(base, "absent")])
    assert.deepEqual(await install(source), { error: "caddy_file_unsafe", path: source });
  assert.deepEqual(await install(other), { error: "caddy_digest_mismatch" });
  await assert.rejects(lstat(target), { code: "ENOENT" });
  assert.deepEqual(await install(good), { installed: target });
  const info = await lstat(target);
  assert(info.isFile());
  assert.equal(info.mode & 0o7777, 0o755);
  assert.equal((await lstat(join(base, "library"))).mode & 0o7777, 0o755);
  // Even a matching digest cannot make shared write access or special mode bits safe.
  for (const mode of [0o775, 0o757, 0o4755, 0o2755, 0o1755]) {
    await chmod(target, mode);
    assert.deepEqual(await install(good), { error: "caddy_file_unsafe", path: target });
    assert.equal((await lstat(target)).mode & 0o7777, mode);
  }
  await chmod(target, 0o644);
  assert.deepEqual(await install(good), { installed: target });
  assert.equal((await lstat(target)).mode & 0o7777, 0o755);
  await rm(target);
  await mkdir(target);
  assert.deepEqual(await install(good), { error: "caddy_file_unsafe", path: target });
  assert((await lstat(target)).isDirectory());
  await rm(target, { recursive: true });
  // An installed link is refused too, even when it leads to the pinned bytes.
  await symlink(good, target);
  assert.deepEqual(await install(good), { error: "caddy_file_unsafe", path: target });
});

test("a hangup of the operator's session ends setup but not the attended service", async t => {
  const { base, args, setup, pid } = await host(t);
  // `silent` gives no code, so setup is still waiting when the session is lost.
  const child = spawn("/usr/bin/python3", args("silent", []), { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const ended = new Promise<NodeJS.Signals | null>(resolve => child.on("close", (_, signal) => resolve(signal)));
  const deadline = performance.now() + 10_000;
  while (!await lstat(join(base, "state/inputs/community-pin.sock")).catch(() => undefined)) {
    assert(child.exitCode === null && child.signalCode === null, "setup exited before the attended service started");
    if (performance.now() >= deadline) {
      child.kill();
      assert.fail("timed out waiting for the attended service");
    }
    await new Promise(r => setTimeout(r, 20));
  }
  process.kill(-child.pid!, "SIGHUP");
  assert.equal(await ended, "SIGHUP");
  assert(alive(await pid()));
  const later = await setup("silent");
  assert.deepEqual([later.code, later.last.status], [3, "attended_wizard_starting"]);
  assert.equal((await setup("clean", "--stop-attended")).last.status, "attended_released");
});

test("the attended session stops with one SIGTERM to its main process, and only then counts as released", async t => {
  const { site, state, setup, commands, pid } = await host(t);
  const first = (await setup()).last.output;
  const stopped = await setup("clean", "--stop-attended");
  assert.deepEqual([stopped.code, stopped.rows], [0, [{ status: "attended_released", permanentUnit: "pirate-web2-a-example.service" }]]);
  assert.deepEqual((await commands("systemctl")).filter(row => row[1] === "kill"),
    [["/usr/bin/systemctl", "kill", "--kill-whom=main", "--signal=SIGTERM", unit]]);
  assert(!(await commands("systemctl")).some(row => row[1] === "stop"));
  assert(!alive(await pid()));
  assert.deepEqual([await readdir(join(state, "control")), (await readdir(join(state, "inputs"))).sort(), await readdir(join(site, "attended"))], [[], staying, []]);
  // Repeating the stop is safe, and a new session gets a new file.
  assert.equal((await setup("clean", "--stop-attended")).last.status, "attended_released");
  assert.notEqual((await setup()).last.output, first);
});

test("an unclean stop is refused, keeps its evidence and blocks another start", async t => {
  const { state, setup, commands } = await host(t), lock = join(state, "control/active-web2-service.json");
  await setup("leaves-lock");
  const found = { error: "attended_not_released", found: ["active-web2-service.json"] };
  assert.deepEqual((await setup("leaves-lock", "--stop-attended")).error, found);
  assert.deepEqual((await setup("clean")).error, found);
  assert((await lstat(lock)).isFile());
  assert.equal((await commands("systemd-run")).length, 1);

  const failed = await host(t);
  await failed.setup("fails");
  assert.deepEqual((await failed.setup("fails", "--stop-attended")).error, { error: "attended_stop_failed", unit });
  // Only dead sockets that always stay were left, so the failed unit can be cleared and started again.
  assert.equal((await failed.setup("fails")).last.status, "attended_wizard_ready");
  assert.equal((await failed.commands("systemctl")).filter(row => row[1] === "reset-failed").length, 1);

  const slow = await host(t);
  await slow.setup("stubborn");
  const waiting = await slow.setup("stubborn", "--stop-attended");
  assert.deepEqual([waiting.code, waiting.last], [3, { status: "attended_still_stopping", unit }]);
  assert(alive(await slow.pid()));

  const dead = await host(t);
  assert.deepEqual((await dead.setup("dies")).error, { error: "attended_service_stopped", unit });
  // The permanent service holds the same lock, so neither action touches it.
  const permanent = await host(t);
  for (const more of [[], ["--stop-attended"]])
    assert.deepEqual((await permanent.setup("permanent", ...more)).error, { error: "controller_already_running" });
});

for (const name of staying)
  test(`a dead ${name} is not a leftover, and setup never removes it`, async t => {
    const { state, setup, commands } = await host(t), inputs = join(state, "inputs"), path = join(inputs, name);
    await bind(t, inputs, name, "dead");
    const before = await lstat(path);
    const stopped = await setup("clean", "--stop-attended");
    assert.deepEqual([stopped.error, stopped.last?.status], [undefined, "attended_released"]);
    const after = await lstat(path);
    assert(after.isSocket());
    assert.deepEqual([after.ino, after.ctimeMs], [before.ino, before.ctimeMs]);
    // The same check stands before a new start.
    const started = await setup();
    assert.deepEqual([started.error, started.last?.status], [undefined, "attended_wizard_ready"]);
    assert.equal((await commands("systemd-run")).length, 1);
  });

/** Neither a stop nor a start goes on, and what was found stays as it was. */
async function refused({ state, setup, commands }: Awaited<ReturnType<typeof host>>, name: string) {
  const path = join(state, "inputs", name), before = await lstat(path);
  const found = { error: "attended_not_released", found: [name] };
  assert.deepEqual((await setup("clean", "--stop-attended")).error, found);
  assert.deepEqual((await setup()).error, found);
  assert.deepEqual(await commands("systemd-run"), []);
  const after = await lstat(path);
  assert.deepEqual([after.ino, after.mode, after.ctimeMs], [before.ino, before.mode, before.ctimeMs]);
}

test("a Telegram or Dance socket that has a listener is still a leftover", async t => {
  for (const name of staying) for (const way of ["live", "full"] as const) {
    const one = await host(t);
    await bind(t, join(one.state, "inputs"), name, way);
    await refused(one, name);
  }
});

test("a link, file, folder or pipe in place of a Telegram or Dance socket is still a leftover", async t => {
  for (const name of staying) {
    // The link leads to a dead socket, which would pass if the link were followed.
    const linked = await host(t);
    await bind(t, linked.base, "dead.sock", "dead");
    await symlink(join(linked.base, "dead.sock"), join(linked.state, "inputs", name));
    await refused(linked, name);
    // A connection to a plain file is refused like one to a dead socket.
    const file = await host(t);
    await writeFile(join(file.state, "inputs", name), "");
    await refused(file, name);
    const folder = await host(t);
    await mkdir(join(folder.state, "inputs", name));
    await refused(folder, name);
    const pipe = await host(t);
    await run("/usr/bin/mkfifo", [join(pipe.state, "inputs", name)]);
    await refused(pipe, name);
  }
});

test("a dead pin or speech socket is still a leftover", async t => {
  for (const name of ["community-pin.sock", "community-speech.sock"]) {
    const one = await host(t);
    await bind(t, join(one.state, "inputs"), name, "dead");
    await refused(one, name);
  }
});
