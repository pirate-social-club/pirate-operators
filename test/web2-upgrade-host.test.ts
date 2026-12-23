// `community-upgrade`, the one command of an upgrade, without a server.
// Ways this can fail:
// 1. A power cut or a kill at any moment leaves the site down until a person comes.
// 2. After a restart, a service runs from the unit of the other version.
// 3. A new version that never answers stays, or the way back needs a decision.
// 4. A restart at the wrong time begins an upgrade that nobody has signed.
// 5. A refusal before the stop costs an outage.
// 6. The command runs a program that is not from the release with this digest.
// 7. A repeat takes away the copy of the program that the boot unit needs.
// 8. A unit differs from the one that the release itself renders.
// 9. The service account's helper follows a planted link or keeps half a file.
// 10. The release is built for a folder that the command refuses.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, chown, copyFile, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { checkoutAccount } from "./fixtures/web2-shipment-root.ts";

const run = promisify(execFile);
const python = "/usr/bin/python3", linux = join(import.meta.dirname, "../deploy/linux"), parts = join(linux, "web2-upgrade-host");
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function folder(t: TestContext, parent = tmpdir()) {
  const path = await realpath(await mkdtemp(join(parent, "web2-upgrade-host-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("every interruption of the switch ends with a site that runs", { timeout: 300_000 }, async () => {
  const model = join(import.meta.dirname, "fixtures/web2-upgrade-host-model.py");
  const { stderr } = await run(python, ["-I", "-B", model], { maxBuffer: 64 * 1024 ** 2 });
  assert.match(stderr, /^Ran [1-9][0-9]* tests[^]*\nOK\n$/m);
});

test("both units are the ones that the release renders", async () => {
  const id = "site-1", root = "/srv/site/gen-2/release", config = "/srv/site/state/service.json";
  const line = (program: string, rest: string) => `${root}/toolchain/node --import ${root}/toolchain/node_modules/tsx/dist/loader.mjs ${root}/source/deploy/linux/${program} ${rest}`;
  const web = { installationId: id, unitName: `pirate-web2-${id}.service`, keyAgentUnit: `pirate-web2-agent-${id}.service`,
    execStart: line("web2-service-boot.ts", config) };
  const agent = { installationId: id, unitName: `pirate-web2-agent-${id}.service`,
    execStart: line("web2-host-agent-cli.ts", `--action serve --config ${config}`) };
  // The release renders units only for the ordinary account that asks. The
  // hosted shards run as root.
  const rendered = await run(process.execPath, ["--input-type=module", "-e", `
import { userInfo } from "node:os";
const { renderSystemdSystemUnit: web } = await import(${JSON.stringify(pathToFileURL(join(linux, "web2-host-provision.ts")).href)});
const { renderWeb2HostAgentSystemdUnit: agent } = await import(${JSON.stringify(pathToFileURL(join(linux, "web2-host-agent.ts")).href)});
const [a, b, c] = ${JSON.stringify([web, { ...web, dockerSocketGid: 991, runtimeDirectory: "/run/site-run" }, agent])};
const serviceUser = userInfo().username;
console.log(JSON.stringify([serviceUser, web({ ...a, serviceUser }), web({ ...b, serviceUser }), agent({ ...c, serviceUser })]));`],
  process.getuid!() === 0 ? checkoutAccount() : {});
  const [user, ...expected] = JSON.parse(rendered.stdout);
  const { stdout } = await run(python, ["-I", "-B", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import units
a = sys.argv[2:]
print(json.dumps([units.web_unit(*a), units.web_unit(*a, "991", "site-run"), units.agent_unit(*a)]))`, parts, id, user, root, config]);
  assert.deepEqual(JSON.parse(stdout), expected);
});

test("the command accepts the folder that the release build chooses", async t => {
  const base = await folder(t), commit = "0123456789abcdef0123456789abcdef01234567";
  const chosen = (await run("bash", [join(import.meta.dirname, "../harness/ci/build-release.sh"), "path", commit])).stdout.trim();
  // The real rule, with its own /srv moved below a temporary folder.
  const accepts = async (root: string) => JSON.parse((await run(python, ["-I", "-B", "-c", `
import json, os, sys
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
import base, prepare
moved = lambda path: Path(sys.argv[2]) / Path(path).relative_to("/")
prepare.SRV, base.UID = moved(base.SRV), os.geteuid()
copy = prepare.Copy(SimpleNamespace(work=None, done={"verify": {"root": str(moved(sys.argv[3]))}}), None)
try:
    copy.parent()
    print(json.dumps("accepted"))
except base.Stop as stop:
    print(json.dumps(str(stop)))`, parts, base, root])).stdout) as string;
  assert.equal(await accepts(chosen), "accepted");
  assert.equal((await stat(join(base, dirname(chosen)))).mode & 0o777, 0o700);
  assert.match(await accepts("/opt/pirate/releases/01234567"), /release_folder_unexpected/);
});

test("the command takes its program only from the release with this digest", async t => {
  const base = await folder(t), release = join(base, "release"), tree = join(base, "tree/release/source/deploy/linux");
  const cli = "web2-upgrade-host-cli.py", program = { [cli]: "print('new')\n", "web2-upgrade-host/base.py": "x = 1\n" };
  await mkdir(join(tree, "web2-upgrade-host"), { recursive: true });
  await mkdir(release);
  await mkdir(join(base, "sbin"));
  for (const [name, text] of Object.entries(program)) await writeFile(join(tree, name), text);
  await writeFile(join(tree, "web2-upgrade-host/extra.py"), "raise SystemExit('not listed')\n");
  await run("tar", ["-C", join(base, "tree"), "-czf", join(release, "release-primary.tar"), "release"]);
  const files = Object.fromEntries(Object.entries(program).map(([name, text]) => ["source/deploy/linux/" + name, sha256(text)]));
  await writeFile(join(release, "bootstrap-body.json"), JSON.stringify({ files }));
  for (const name of ["image.tar", "release-build-manifest.json", "web2-release-shipment-cli.py"]) await writeFile(join(release, name), name);
  const index: Record<string, { size: number; sha256: string }> = {};
  for (const name of ["release-primary.tar", "bootstrap-body.json", "image.tar", "release-build-manifest.json", "web2-release-shipment-cli.py"]) {
    const data = await readFile(join(release, name));
    index[name] = { size: data.length, sha256: sha256(data) };
  }
  const shipment = JSON.stringify({ schema: "pirate.web2-release-shipment/1", files: index }), digest = sha256(shipment);
  await writeFile(join(release, "shipment.json"), shipment);
  await run("chmod", ["-R", "go-w", release]);
  const install = (pin = digest) => run(python, ["-I", "-B", "-c", `
import importlib.util, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("cli", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base = Path(sys.argv[2])
m.LIBRARY, m.COMMAND = base / "library", base / "sbin/community-upgrade"
print(m.install(base / "release", sys.argv[3]))`, join(linux, cli), base, pin]);
  const refused = (code: string, pin?: string) =>
    assert.rejects(install(pin), (error: { stderr: string }) => JSON.parse(error.stderr).error === code);

  await refused("release_digest_mismatch", "0".repeat(64));
  await assert.rejects(readlink(join(base, "sbin/community-upgrade")), { code: "ENOENT" });
  const target = join(base, "library", digest);
  assert.equal((await install()).stdout.trim(), join(target, cli));
  assert.equal(await readlink(join(base, "sbin/community-upgrade")), join(target, cli));
  assert.equal(await readFile(join(target, "web2-upgrade-host/base.py"), "utf8"), program["web2-upgrade-host/base.py"]);
  await assert.rejects(readFile(join(target, "web2-upgrade-host/extra.py")), { code: "ENOENT" });

  // A repeat keeps the same copy, and never replaces one that was changed.
  const { ino } = await stat(join(target, cli));
  await install();
  assert.equal((await stat(join(target, cli))).ino, ino);
  await writeFile(join(target, "web2-upgrade-host/base.py"), "x = 2\n");
  await refused("installed_program_changed");
  await writeFile(join(target, "web2-upgrade-host/base.py"), program["web2-upgrade-host/base.py"]);

  await chmod(join(release, "image.tar"), 0o666);
  await refused("release_folder_not_private");
});

test("the service account's helper replaces whole files and follows no link", async t => {
  // As root, a place that the account 1000 can enter.
  const root = process.getuid!() === 0, base = await folder(t, root ? "/tmp" : tmpdir());
  // The program refuses any other account, as on a server.
  assert(root || process.getuid!() === 1000, "this test needs root or the account 1000");
  const home = join(base, "home"), outside = join(base, "outside");
  await mkdir(home, { mode: 0o700 });
  await writeFile(outside, "kept");
  if (root) { await chmod(base, 0o711); await chown(home, 1000, 1000); }
  const program = join(base, "program");
  await mkdir(program);
  for (const name of ["account.py", "base.py"]) await copyFile(join(parts, name), join(program, name));
  const helper = async (input: string, ...args: string[]) => {
    const going = run(python, ["-I", "-B", join(program, "account.py"), ...args], root ? { uid: 1000, gid: 1000 } : {});
    going.child.stdin!.end(input);
    return (await going).stdout;
  };
  const file = join(home, "a/b.json");
  await helper("one", "put", file, sha256("one"));
  await assert.rejects(helper("half", "put", file, sha256("whole")), /release_file_changed/);
  assert.equal(await helper("", "get", file, "100"), "one");
  await symlink(outside, join(dirname(file), "link"));
  await assert.rejects(helper("", "get", join(dirname(file), "link"), "100"));
  await helper("new", "put", join(dirname(file), "link"), sha256("new"));
  assert.equal(await readFile(outside, "utf8"), "kept");
  await assert.rejects(helper("", "get", file, "2"), /file_too_large/);
});
