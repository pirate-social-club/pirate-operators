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
// 9. A server that cannot reach its own public address counts as down for ever,
//    or a listener without the community behind it counts as up.
// 10. The SSH line for the owner has gaps, or names an address of nobody.
// 11. The service account's helper follows a planted link or keeps half a file.
// 12. The release is built for a folder that the command refuses.
// 13. A full disk is noticed only after the stop, or leaves a partial copy.
// 14. A repeat after a fallback meets signed records of another plan, for ever.
// 15. An interrupted look at the database leaves a copy of it, or clearing one
//     takes the copy of a process that still reads it, or follows a link.
// 16. Ctrl-C ends in a traceback, claims that nothing happened while the site is
//     down, or stops the switch halfway.
// 17. The boot unit gives up for good over something that passes: a lock that
//     is taken, or a network that is away for hours. Or it waits for a person
//     and says so nowhere. Or its records fill the disk.
// 18. A disk with discard goes unnoticed, another disk is blamed, or the
//     warning refuses the upgrade or comes with every look at the space.
// 19. The clean-up takes the running version, the one before it, or what a way
//     back or a journal needs; begins before the new version answers; leaves half
//     a copy that a repeat takes for whole; follows a link; deletes one large
//     piece at once; or turns a finished upgrade into a failure.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { chmod, chown, copyFile, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir, uptime } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createRedirectLeaf } from "../deploy/linux/web2-host-keys.ts";
import { canonicalDigest, signRecord } from "../deploy/linux/installed-records.ts";
import { sshForwardingHint } from "../deploy/linux/operator-forwarding.ts";
import { planDocument } from "../packages/community/hosted-enrollment.ts";
import { uploadsLeave } from "../packages/community-media/room.ts";
import { enrollmentPlan } from "./fixtures/wizard-operator-enrollment.ts";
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

test("a finished upgrade deletes only what no way back needs", { timeout: 300_000 }, async () => {
  const model = join(import.meta.dirname, "fixtures/web2-upgrade-clean-model.py");
  const { stderr } = await run(python, ["-I", "-B", model], { maxBuffer: 64 * 1024 ** 2 });
  assert.match(stderr, /^Ran [1-9][0-9]* tests[^]*\nOK\n$/m);
});

test("either side of private Live comes back whole after a stop at any point", { timeout: 60_000 }, async () => {
  const { stderr } = await run(python, ["-I", "-B", join(import.meta.dirname, "fixtures/web2-upgrade-live.py")]);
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

// Ways to fail: uploads fill the disk until the download, the copies of the release or
// those of the database no longer fit; or they stop long before that.
test("an upgrade still fits on one disk that uploads have filled", async () => {
  const GIB = 1024 ** 3;
  // The release of 24 December 2026.
  const release = { "release-primary.tar": 541378560, "image.tar": 769273344, "bootstrap-body.json": 4164955 };
  const fits = async (free: number, database: number) => JSON.parse((await run(python, ["-I", "-B", "-c", `
import contextlib, io, json, shutil, sys
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
import base, download, host, prepare
free, database, files = int(sys.argv[2]), int(sys.argv[3]), json.loads(sys.argv[4])
size, image, archive, installed = sum(files.values()), files["image.tar"], files["release-primary.tar"], 29113
base.disk = lambda path: (1, free)
shutil.disk_usage = lambda path: SimpleNamespace(free=free)
h = SimpleNamespace(id="site", docker_folders=lambda: ["/docker"], warned=True, as_service=lambda action: str(database).encode(),
    done={"release": {"files": {name: {"size": n} for name, n in files.items()}, "root": "/srv/release", "installedFiles": installed}, "place": {"root": "/srv/release"}},
    facts={"databaseDirectory": "/db", "maintenanceDirectory": "/copies", "databaseCopies": {"maintenance": 3, "database": 2}, "stateRoot": "/state", "bindingDirectory": "/plans"})
copy = prepare.Copy(SimpleNamespace(work=None, id=h.id, docker_folders=h.docker_folders, done={"release": h.done["release"]}), None)
answer = "fits"
with contextlib.redirect_stdout(io.StringIO()):
    try:
        download.room("/downloads", size)
        free -= size
        copy.check_space()
        free -= size + 4 * image + archive + 4096 * installed
        host.Host.check_space(h)
    except (base.Stop, download.Refused) as stop:
        answer = str(stop)
print(json.dumps(answer))`, parts, String(free), String(database), JSON.stringify(release)])).stdout) as string;
  for (const database of [0, GIB, 20 * GIB]) {
    assert.equal(await fits(uploadsLeave(database), database), "fits");
    // The databases go on growing when no upload fits any more, by half and then by more.
    const half = database / 2, full = uploadsLeave(database);
    assert.equal(await fits(full - half, database + half), "fits");
    assert.equal(await fits(full - 2 * half - GIB, database + 2 * half), "disk_space_insufficient");
  }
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
print(m.install(base / "release", sys.argv[3]))
m.os.geteuid = lambda: 0
m.__file__ = str(m.LIBRARY / sys.argv[3] / m.NAME)
m.upgrade = lambda *a: 0
m.main([str(base / "release"), sys.argv[3]])`, join(linux, cli), base, pin]);
  const refused = (code: string, pin?: string) =>
    assert.rejects(install(pin), (error: { stderr: string }) => JSON.parse(error.stderr).error === code);

  // A disk that is full while the program is copied: an answer, and nothing left.
  await assert.rejects(run(python, ["-I", "-B", "-c", `
import errno, importlib.util, os, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("cli", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
base = Path(sys.argv[2])
m.LIBRARY, m.COMMAND = base / "library", base / "sbin/community-upgrade"
def full(path): raise OSError(errno.ENOSPC, "full")
m.sync, m.os.geteuid = full, lambda: 0
m.owned = lambda path: path
m.main([str(base / "release"), sys.argv[3]])`, join(linux, cli), base, digest]), (error: { stderr: string }) => {
    const { error: code, cause } = JSON.parse(error.stderr);
    return code === "upgrade_program_not_installed" && cause === "ENOSPC";
  });
  assert.deepEqual(await readdir(join(base, "library")), []);

  await refused("release_digest_mismatch", "0".repeat(64));
  await assert.rejects(readlink(join(base, "sbin/community-upgrade")), { code: "ENOENT" });
  const target = join(base, "library", digest);
  assert.equal((await install()).stdout.trim(), join(target, cli));
  assert.equal(await readlink(join(base, "sbin/community-upgrade")), join(target, cli));
  assert.equal(await readFile(join(target, "web2-upgrade-host/base.py"), "utf8"), program["web2-upgrade-host/base.py"]);
  await assert.rejects(readFile(join(target, "web2-upgrade-host/extra.py")), { code: "ENOENT" });

  // A repeat keeps the same copy, restores a missing or stale command link, and never links or replaces one that was changed.
  const { ino } = await stat(join(target, cli));
  await rm(join(base, "sbin/community-upgrade"));
  await install();
  assert.equal((await stat(join(target, cli))).ino, ino);
  assert.equal(await readlink(join(base, "sbin/community-upgrade")), join(target, cli));
  await rm(join(base, "sbin/community-upgrade"));
  await symlink(join(base, "library/older", cli), join(base, "sbin/community-upgrade"));
  await install();
  assert.equal((await stat(join(target, cli))).ino, ino);
  assert.equal(await readlink(join(base, "sbin/community-upgrade")), join(target, cli));
  await rm(join(base, "sbin/community-upgrade"));
  await writeFile(join(target, "web2-upgrade-host/base.py"), "x = 2\n");
  await refused("installed_program_changed");
  await assert.rejects(readlink(join(base, "sbin/community-upgrade")), { code: "ENOENT" });
  await writeFile(join(target, "web2-upgrade-host/base.py"), program["web2-upgrade-host/base.py"]);

  await chmod(join(release, "image.tar"), 0o666);
  await refused("release_folder_not_private");
});

test("a site counts as up when it answers on this server, whatever its public address does", async t => {
  const base = await folder(t), key = join(base, "key.pem"), cert = join(base, "cert.pem");
  await run("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
    "-keyout", key, "-out", cert, "-subj", "/CN=site.invalid", "-addext", "subjectAltName=DNS:site.invalid"]);
  let health: object = { schema: "pirate.community-application/1", infrastructure: "provisioned", signIn: "available" };
  const hosts = new Set<string | undefined>();
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, reply) => {
    hosts.add(request.headers.host);
    reply.end(JSON.stringify(health));
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const ask = async (name: string) => JSON.parse((await run(python, ["-I", "-B", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import host
host.SITE_WAIT = 0
h = host.Host("site", "0" * 64)
h.facts = {"origin": sys.argv[2]}
print(json.dumps([h.site_answers(), h.reachable()]))`, parts, `https://${name}:${port}`], { env: { ...process.env, SSL_CERT_FILE: cert } })).stdout);
  // Nothing resolves a name under .invalid, as nothing leads back through such a router.
  assert.deepEqual(await ask("site.invalid"), [true, false]);
  assert.deepEqual([...hosts], [`site.invalid:${port}`]);
  assert.deepEqual(await ask("other.invalid"), [false, false], "the certificate must be for this site");
  health = { status: "ok" };
  assert.deepEqual(await ask("site.invalid"), [false, false]);
});

test("the owner's SSH line is complete although sudo drops the address", async () => {
  const program = `import json, sys; sys.path.insert(0, sys.argv[1]); import owner; print(json.dumps(owner.ssh_login()))`;
  // The outer shell has the SSH session. Its child, as under sudo, has not.
  const login = async (connection: string) => JSON.parse((await run("/bin/bash", [
    "-c", `env -u SSH_CONNECTION SUDO_USER=operator ${python} -I -B -c "$1" "$2"; true`, "bash", program, parts,
  ], { env: { PATH: process.env.PATH, SSH_CONNECTION: connection } })).stdout);
  const line = ({ destination, port }: { destination: string; port: number }) =>
    sshForwardingHint(4100, { PIRATE_SSH_DESTINATION: destination, PIRATE_SSH_PORT: String(port) }).command;
  assert.equal(line(await login("198.51.100.7 50000 203.0.113.9 22")), "ssh -L localhost:4100:127.0.0.1:4100 operator@203.0.113.9");
  assert.equal(line(await login("2001:db8::7 50000 2001:db8::9 2222")), "ssh -L localhost:4100:127.0.0.1:4100 -p 2222 operator@[2001:db8::9]");
  assert.equal(await login("198.51.100.7 50000 $(reboot) 22"), null);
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

  // The copies of the database, with the process in the name.
  const gone = run("/usr/bin/true", []), dead = gone.child.pid!;
  await gone;
  const copy = async (name: string, hours = 0) => {
    const path = join(home, "pirate-web2-inspect-" + name), then = Date.now() / 1000 - hours * 3600;
    await mkdir(path, { mode: 0o700 });
    await writeFile(join(path, "snapshot.sqlite"), "a member's row");
    if (root) await chown(path, 1000, 1000);
    await utimes(path, then, then);
  };
  await copy(`${dead}-abc123`);
  await copy(`${process.pid}-abc123`);
  await copy(`${process.pid}-before`, uptime() / 3600 + 1);  // Of another process, before the restart.
  await copy("abc123", 5);  // As an earlier release named it.
  await copy("def456");
  await symlink(outside, join(home, `pirate-web2-inspect-${dead}-link00`));
  await helper("", "clear_copies", home);
  assert.deepEqual((await readdir(home)).filter(name => name.startsWith("pirate-")).sort(),
    [`${process.pid}-abc123`, `${dead}-link00`, "def456"].map(name => "pirate-web2-inspect-" + name).sort());
  assert.equal(await readFile(outside, "utf8"), "kept");
});

async function installedSite(t: TestContext) {
  const releases: string[] = [];
  t.after(async () => {
    if (releases.length) {
      const { restoreWritable } = await import("./fixtures/web2-upgrade-installation.ts");
      for (const root of releases) await restoreWritable(root);
    }
  });
  const base = await folder(t);
  await chmod(base, 0o700);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = { keyId: "site", spki: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const signed = (body: object) => signRecord(body, trust, privateKey.export({ format: "der", type: "pkcs8" }));
  const service = join(base, "service.json"), profile = join(base, "profile.json");
  const admission = join(base, "admission.json"), original = join(base, "web2-original.json");
  await mkdir(join(base, "service-secrets"), { mode: 0o700 });
  const selectWizard = (wizardDirectory: string) =>
    writeFile(profile, JSON.stringify({ frontPort: 4100, innerPort: 4101, wizardDirectory }), { mode: 0o600 });
  await selectWizard(join(base, "wizard"));
  await writeFile(admission, JSON.stringify(signed({ expiresAt: 1_900_000_000_000 })), { mode: 0o600 });
  await writeFile(original, JSON.stringify(signed({ draft: { enrollment: { communityId: "0x" + "aa".repeat(32) } } })), { mode: 0o600 });

  const askFacts = async (live?: object, writerBeside = false, ingress = {}, origin = "https://community.example", generation = 1,
    files?: Record<string, string>) => {
    const root = files ? join(base, "release-" + generation) : generation === 1 ? "/srv/old" : "/srv/new";
    const current = files ? join(base, "generation-" + generation, "service.json") : service;
    let release;
    if (files) {
      const { createImmutableReleaseTree } = await import("./fixtures/web2-upgrade-installation.ts");
      await mkdir(join(dirname(current), "service-secrets"), { recursive: true, mode: 0o700 });
      releases.push(root);
      release = await createImmutableReleaseTree(root, String(generation).repeat(40), "a".repeat(40), "sha256:" + "b".repeat(64),
        {}, "gen" + generation, trust, privateKey.export({ format: "der", type: "pkcs8" }), undefined, files);
    }
    await writeFile(current, JSON.stringify({ trust, release: release ?? signed({ root }), runtimeProfileFile: profile }), { mode: 0o600 });
    await writeFile(join(dirname(current), "service-secrets/backend.json"), JSON.stringify({
      wizardDirectory: join(base, "wizard"),
      controlDirectory: join(base, "control"),
      dns: { serverIpv4: "203.0.113.10" },
      bindingPolicy: signed({
        installationId: "site-1", origin, generation, expiresAt: 1_900_000_000_000,
        bindingDirectory: base, currentAdmissionFile: admission,
        ...(release && { nativeRuntimeDirectory: join(base, "sockets"),
          bootstrapArtifactDigest: release.body.artifactDigest, bootstrapSourceDigest: release.body.sourceDigest }),
        graph: { ...(files && { durableScope: "7".repeat(64) }), releaseRoot: root, readbackKeyFile: join(base, "sockets/readback"), stateRoots: { database: join(base, "db") } },
        target: {
          resourceDirectory: join(base, "res"), stateRoot: join(base, "state"), maintenanceDirectory: join(base, "maint"),
          docker: "/usr/bin/docker", dockerSha256: "d".repeat(64),
          containers: [{ key: "app", name: "app", user: "1000:1000", argv: ["/bin/app"], network: "net", ports: [{ ip: "127.0.0.1", host: 8080, container: 8080 }] }],
        },
        ingress: writerBeside ? { writer: { writerHost: "writer.example", gatewayHost: "gateway.example", siteNetwork: "172.18.0.0/16", siteIpv4: "203.0.113.10" } } : ingress,
        ...(live ? { live } : {}),
      }),
    }), { mode: 0o600 });
    const going = run(process.execPath, [join(linux, "web2-upgrade-host-facts.ts"), "facts"]);
    going.child.stdin!.end(JSON.stringify({ current }));
    return JSON.parse((await going).stdout) as Record<string, unknown>;
  };

  return { base, askFacts, selectWizard };
}

// An interrupted preparation could forget a primary, accept a boolean as a
// digest or keep the approval after changing only the unused rollover pin.
test("primary Handshake preparation and the last check before shutdown compare every signed fact", async t => {
  const { base, askFacts } = await installedSite(t);
  const name = "site.hns-test", origin = "https://" + name;
  const leaf = await createRedirectLeaf(base, name);
  const allowedSpkiSha256 = [...leaf.allowedSpkiSha256, "b".repeat(64)];
  const entrance = { ...leaf, allowedSpkiSha256 };
  const ingress = {
    schema: "pirate.linux-public-ingress/1", origin, upstreamServerName: name, upstream: "https://127.0.0.1:43443",
    upstreamCaFile: "/config/root", upstreamCaSha256: "0".repeat(64), executable: "/tools/caddy", executableSha256: "1".repeat(64),
    configurationFile: "/config/Caddyfile", dataDirectory: "/state/caddy", httpPort: 80, httpsPort: 443,
    tls: { kind: "hns-primary", entrance },
  };
  const facts = await askFacts(undefined, false, ingress, origin);
  const primary = { name, tlsCertSha256: leaf.tlsCertSha256, allowedSpkiSha256 };
  const names = { hns: true, ens: false, primary };
  const read = async (current: object, stage: "first" | "repeat" | "switch" | "interrupted" | "rolled_back") => {
    const { stdout } = await run(python, ["-I", "-B", "-c", `
import json, sys, tempfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import base, host, prepare, switch
original, current, stage = json.loads(sys.argv[2])
h = host.Host("site-1", "0" * 64)
h.helper = lambda action, **options: current
def unexpected(*args, **kwargs): raise AssertionError("unexpected write, approval or shutdown")
h.arm = h.terminate = h.operation_file = h.run = unexpected
if stage != "first":
    h.done["facts"] = h.facts = original
try:
    if stage == "switch":
        h.done.update(owner={}, candidate={"restartDeadlineAt": 2**52})
        h.check_docker = lambda: None
        switch.Switch(h, {"web": "web", "agent": "agent"}, unexpected).advance()
    else:
        step = prepare.Copy(h, None)
        step.service_file = lambda: original["service"]
        h.done["release"] = {"root": "/srv/new", "planDirectory": original["bindingDirectory"]}
        h.clear_copies = h.check_docker = h.check_live = h.check_rewards = h.check_space = lambda: None
        with tempfile.TemporaryDirectory() as directory:
            h.state = Path(directory)
            if stage == "repeat":
                h.save = unexpected
            if stage in ("interrupted", "rolled_back"):
                h.done.update(window={}, candidate={}, owner={})
                if stage == "rolled_back":
                    h.save_stage("rolled_back")
                    h.save_stage("ready")
                attempt = h.attempt()
            step.look()
            saved = h.done if stage == "repeat" else json.loads((h.state / "steps.json").read_text())
            if stage in ("interrupted", "rolled_back"):
                assert saved["attempt"] > attempt and not {"window", "candidate", "owner"}.intersection(saved)
            print(json.dumps(["prepared", saved["facts"]]))
except base.Stop as stop:
    print(json.dumps([stop.reason, stop.facts.get("checkedPrimary")]))
`, parts, JSON.stringify([facts, current, stage])]);
    return JSON.parse(stdout);
  };
  const placement = (host: string, pins: string[], address = facts.serverIpv4) => ({
    ingressSha256: canonicalDigest(ingress),
    records: [host + ". A " + address, ...pins.map(pin => "_443._tcp." + host + ". TLSA 3 1 1 " + pin)],
  });
  const changed = (change: object) => {
    const next = { ...primary, ...change };
    return { ...facts, names: { ...names, primary: next },
      primaryPlacement: placement(next.name, Array.isArray(next.allowedSpkiSha256) ? next.allowedSpkiSha256 : []) };
  };
  for (const stage of ["first", "repeat", "switch"] as const) {
    assert.deepEqual(await read(facts, stage), stage === "switch"
      ? ["hns_primary_trust_unavailable", { ...primary, origin }] : ["prepared", facts]);
    assert.deepEqual(facts.primaryPlacement, placement(name, allowedSpkiSha256));
    for (const invalid of [
      { ...facts, primaryPlacement: undefined }, { ...facts, primaryPlacement: placement(name, allowedSpkiSha256.slice(1)) },
      { ...facts, primaryPlacement: placement("other.hns-test", allowedSpkiSha256) },
      { ...facts, names: { hns: true, ens: false } }, { ...facts, hostnameMode: null },
      ...[{ hns: 1 }, { hns: false }, { ens: 0 }, { primary: null }, { extra: false }].map(x => ({ ...facts, names: { ...names, ...x } })),
      { ...facts, origin: origin + ":443" }, changed({ name: "other.hns-test" }), changed({ extra: true }),
      { ...changed({ name: "site.localhost" }), origin: "https://site.localhost" },
      changed({ tlsCertSha256: true }), changed({ tlsCertSha256: "A".repeat(64) }),
      ...[[], [null], ["short"], [...allowedSpkiSha256, "c".repeat(64)], ["b".repeat(64), "b".repeat(64)]]
        .map(pins => changed({ allowedSpkiSha256: pins })),
    ]) assert.deepEqual(await read(invalid, stage), ["installed_facts_unexpected", null]);
    if (stage === "first") continue;
    for (const different of [
      { ...facts, serverIpv4: "192.0.2.11", primaryPlacement: placement(name, allowedSpkiSha256, "192.0.2.11") },
      { ...facts, primaryPlacement: { ...placement(name, allowedSpkiSha256), ingressSha256: "d".repeat(64) } },
      changed({ tlsCertSha256: "a".repeat(64) }), changed({ allowedSpkiSha256: [...leaf.allowedSpkiSha256, "c".repeat(64)] }),
      changed({ allowedSpkiSha256: [...allowedSpkiSha256].reverse() }),
      { ...changed({ name: "other.hns-test" }), origin: "https://other.hns-test" },
      await askFacts(undefined, false, { hnsRedirect: leaf }, origin), await askFacts(undefined, false, {}, origin),
    ]) assert.deepEqual(await read(different, stage), ["installed_site_changed", null]);
  }
  // Connecting a bot or adding ENS invalidates the approval. A plain repeat
  // must be able to record the new facts and start a fresh attempt.
  for (const updated of [
    { ...facts, telegram: { botId: "12345", generation: 1 } },
    { ...facts, names: { ...names, ens: true } },
  ]) {
    assert.deepEqual(await read(updated, "switch"), ["installed_site_changed", null]);
    for (const stage of ["interrupted", "rolled_back"] as const)
      assert.deepEqual(await read(updated, stage), ["prepared", updated]);
  }

  // The host reads the prepared request again before offering it for approval.
  const { stdout } = await run(python, ["-I", "-B", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import base, host, prepare
facts, ingress = json.loads(sys.argv[2])
h = host.Host("site-1", "0" * 64)
h.facts, h.done["candidate"] = facts, {}
step = prepare.Copy(h, None)
row = {"review": "/review", "requestSha256": "0" * 64}
step.pass_config = lambda n: row
policy = {"generation": 2, "installationId": h.id, "origin": facts["origin"], "ingress": ingress,
          "target": {"dockerSha256": facts["dockerSha256"]}}
for change in [{}, {"generation": 1}, {"origin": "https://other.hns-test"}, {"installationId": "other"},
               {"ingress": dict(ingress, tls={"kind": "local-fixture-ca"})},
               {"ingress": dict(ingress, upstreamCaFile="/other")}]:
    h.get = lambda *args: json.dumps({"successorPolicyBody": {**policy, **change}})
    try:
        assert step.first() == row and not change, change
    except base.Stop as stop:
        assert change and stop.reason == "installed_site_changed", stop.reason
print("checked request")
`, parts, JSON.stringify([facts, ingress])]);
  assert.equal(stdout.trim(), "checked request");
  await writeFile(leaf.tlsCertFile, Buffer.concat([await readFile(leaf.tlsCertFile), Buffer.from("\n")]));
  await assert.rejects(askFacts(undefined, false, ingress, origin), /hns_primary_identity_unavailable/);
});

// A primary must never be offered another name or mistaken for the optional redirect.
test("primary Handshake upgrade facts keep the verified name and refuse unsupported upgrades", async t => {
  const { base, askFacts, selectWizard } = await installedSite(t);
  const name = "site.hns-test", origin = "https://" + name;
  const entrance = await createRedirectLeaf(base, name);
  const ingress = {
    schema: "pirate.linux-public-ingress/1", origin, upstreamServerName: name, upstream: "https://127.0.0.1:43443",
    upstreamCaFile: "/config/root", upstreamCaSha256: "0".repeat(64), executable: "/tools/caddy", executableSha256: "1".repeat(64),
    configurationFile: "/config/Caddyfile", dataDirectory: "/state/caddy", httpPort: 80, httpsPort: 443,
    tls: { kind: "hns-primary", entrance },
  };
  const facts = (change = {}) => askFacts(undefined, false, { ...ingress, ...change }, origin);
  assert.deepEqual((await askFacts()).names, { hns: false, ens: false });
  assert.deepEqual((await askFacts(undefined, false, { hnsRedirect: entrance })).names, { hns: true, ens: false });
  const primary = await facts(), { tlsCertSha256, allowedSpkiSha256 } = entrance;
  assert.equal(primary.primaryCertificate, await readFile(entrance.tlsCertFile, "utf8"));
  assert.deepEqual(primary.names, { hns: true, ens: false, primary: { name, tlsCertSha256, allowedSpkiSha256 } });
  const { stdout } = await run(python, ["-I", "-B", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import base, host
h = host.Host("site-1", "0" * 64)
h.helper = lambda action, **_: json.loads(sys.argv[2])
h.facts = json.loads(sys.argv[2])
try: h.verify_owner()
except base.Stop as stop: print(stop.reason)`, parts, JSON.stringify(primary)]);
  assert.equal(stdout.trim(), "hns_primary_trust_unavailable");
  const wizard = join(base, "wizard"), journal = join(wizard, "web2-wizard-original.json");
  await mkdir(wizard, { mode: 0o700 });
  const roles = { controller: `0x${"4".repeat(40)}`, publisher: `0x${"5".repeat(40)}` } as const;
  const site = { name: "Web2 community", origin };
  const plan = planDocument((await enrollmentPlan(roles, site)).plan);
  const ordinary = { ...site, ...roles };
  const request = { ...ordinary, hostname: name, hostnameMode: "hns-primary", hostInstallationId: "site-1" };
  for (const different of [ordinary, { ...request, hostname: "other.hns-test" },
    { ...request, origin: "https://other.hns-test" }, { ...request, hostInstallationId: "site-2" }]) {
    await writeFile(journal, JSON.stringify({ plan, request: different }), { mode: 0o600 });
    await assert.rejects(facts(), /web2_original_selection_changed/);
  }
  await writeFile(journal, JSON.stringify({ plan, request }));
  assert.deepEqual(await facts(), primary);
  await assert.rejects(askFacts(undefined, false, {}, origin), /web2_original_selection_changed/);
  // The service would read another request at the same URL. Even matching
  // requests cannot make two different Wizard directories interchangeable.
  const other = join(base, "other-wizard");
  await mkdir(other, { mode: 0o700 });
  await selectWizard(other);
  for (const saved of [ordinary, request]) {
    await writeFile(join(other, "web2-wizard-original.json"), JSON.stringify({ plan, request: saved }), { mode: 0o600 });
    await assert.rejects(facts(), /web2_upgrade_wizard_directory_changed/);
  }
  await selectWizard(wizard);
  await rm(journal);
  await assert.rejects(facts({ hnsRedirect: entrance }), /hns_primary_selection_invalid/);
  await assert.rejects(facts({ tls: { kind: "hns-primary", entrance: { ...entrance, allowedSpkiSha256: ["0".repeat(64)] } } }),
    /hns_primary_identity_unavailable/);
  await rm(entrance.tlsKeyFile);
  await assert.rejects(facts(), /hns_primary_identity_unavailable/);
  assert.deepEqual((await askFacts(undefined, false, { hnsRedirect: entrance })).names, { hns: true, ens: false });
});

// Trust is closed. Build both installed states ourselves. The offline command
// model supplies approval and tool effects, including failures before completion.
// A stale answer on either side must prevent a successful restart or repeat.
test("primary Handshake upgrade checks both generations on rollback, reboot and repeat", async t => {
  const { base, askFacts } = await installedSite(t);
  const name = "site.hns-test", origin = "https://" + name;
  const leaf = await createRedirectLeaf(base, name);
  const entrance = { ...leaf, allowedSpkiSha256: [...leaf.allowedSpkiSha256, "c".repeat(64)] };
  const ingress = {
    schema: "pirate.linux-public-ingress/1", origin, upstreamServerName: name, upstream: "https://127.0.0.1:43443",
    upstreamCaFile: "/config/root", upstreamCaSha256: "0".repeat(64), executable: "/tools/caddy", executableSha256: "1".repeat(64),
    configurationFile: "/config/Caddyfile", dataDirectory: "/state/caddy", httpPort: 80, httpsPort: 443,
    tls: { kind: "hns-primary", entrance },
  };
  const prior = await askFacts(undefined, false, ingress, origin);
  const next = await askFacts(undefined, false, ingress, origin, 2);
  const { stdout } = await run(python, ["-I", "-B", "-c", `
import json, runpy, sys
model = runpy.run_path(sys.argv[1])
prior, successor = json.loads(sys.argv[2])
command, web = model["command"], model["WEB"]
def server(phase):
    s = model["Server"](phases=model["ROTATED"], fail_at=phase, always=True)
    s.id = prior["installationId"]
    s.done["facts"] = s.facts = prior
    s.done["place"] = {"root": successor["priorRoot"]}
    s.answers, s.reads = [prior, successor], []
    original = s.helper
    def helper(action, **options):
        if action != "facts":
            return original(action, **options)
        assert options["current"] == prior["service"]
        s.reads.append(s.boot)
        return s.answers[s.boot - 1]
    s.helper = helper
    return s

for phase in [*model["ROTATED"], "starting", None]:
    generation, code = (1, 4) if phase else (2, 0)
    s = server(phase)
    assert command(s) == code, (phase, s.said)
    assert s.reads == [generation] and s.boot == generation and s.site_answers(), (phase, s.trace, s.reads)
    s.restart()
    assert command(s, "--continue") == code and s.reads == [generation, generation]
    assert s.done["facts"] == prior and s.running == model["WHOLE"][generation - 1]
    s.answers[generation - 1] = dict(s.answers[generation - 1], serverIpv4="192.0.2.33")
    assert command(s, "--continue") == 5 and "installed_site_changed" in s.said, s.said

    # A changed readback must not start either web unit. Reopening the record
    # after the original identity is restored must finish the saved direction.
    s = server(phase)
    s.answers.reverse()
    assert command(s) == 5 and web not in s.running and web not in s.on, (phase, s.said)
    s.restart()
    s.answers.reverse()
    # Keep the correct generation, root and address. Change one field per boot.
    installed = s.answers[generation - 1]
    names, placement = installed["names"], installed["primaryPlacement"]
    primary = names["primary"]
    for changed in [
        dict(installed, names=dict(names, primary=dict(primary, tlsCertSha256="a" * 64))),
        dict(installed, names=dict(names, primary=dict(primary, allowedSpkiSha256=[primary["allowedSpkiSha256"][0], "b" * 64]))),
        dict(installed, primaryPlacement=dict(placement, ingressSha256="d" * 64)),
    ]:
        s.answers[generation - 1] = changed
        assert command(s, "--continue") == 5 and "installed_site_changed" in s.said, (phase, s.said)
        assert web not in s.running and web not in s.on, phase
        s.restart()
    s.answers[generation - 1] = installed
    assert command(s, "--continue") == code and s.boot == generation and s.site_answers(), s.said
print("checked both directions")
`, join(import.meta.dirname, "fixtures/web2-upgrade-host-model.py"), JSON.stringify([prior, next])]);
  assert.equal(stdout.trim(), "checked both directions");
});

test("primary Handshake paid Live verifies its local writer before outage and on either return", async t => {
  const { base, askFacts } = await installedSite(t);
  const name = "site.hns-test", origin = "https://" + name, serviceIP = "203.0.113.10";
  const entrance = await createRedirectLeaf(base, name);
  const ingress = {
    schema: "pirate.linux-public-ingress/1", origin, upstreamServerName: name, upstream: "https://127.0.0.1:43443",
    upstreamCaFile: "/config/root", upstreamCaSha256: "0".repeat(64), executable: "/tools/caddy", executableSha256: "1".repeat(64),
    configurationFile: "/config/Caddyfile", dataDirectory: "/state/caddy", httpPort: 80, httpsPort: 443,
    tls: { kind: "hns-primary", entrance, placement: { ipv4: serviceIP, ipv6: null, hostFingerprint: "3".repeat(64) } },
  };
  const nodeAuthTokenFile = join(base, "swarm-auth.txt"), feedKeyFile = join(base, "live-feed.hex");

  await writeFile(feedKeyFile, "0x" + "1".padStart(64, "0"), { mode: 0o600 });
  const privateWriter = { serviceIP, serviceHash: sha256("d".repeat(64)), playbackHash: sha256("fixture-".repeat(5)),
    feedOwner: "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf", probeReference: "4".repeat(64), probeSha256: sha256("whole piece") };
  const paid = { schema: "pirate.web2-live-policy/1", enabled: true, hostWallet: "0x" + "11".repeat(20),
    swarmNodeUrl: "https://writer.example", swarmGatewayUrl: "https://gateway.example",
    feedKeyFile, paidOwner: "0x" + "22".repeat(20), gnosisRpcUrls: ["https://a.example", "https://b.example"] };
  const live = { ...paid, privateWriter };
  await assert.rejects(askFacts({ ...live, nodeAuthTokenFile }, false, ingress, origin));
  const files: Record<string, string> = {};
  for (const file of ["bee-proxy.mjs", "viewer-pieces.mjs", "install-writer.py", "one_server.py", "writer_binding.py",
    "private-live-service.ts", "private-live-peer.ts", "private-live-author.ts"])
    files["source/deploy/bee-writer/" + file] = await readFile(join(linux, "../bee-writer", file), "utf8");
  files["source/deploy/linux/private-live-installed.ts"] = await readFile(join(linux, "private-live-installed.ts"), "utf8");
  const prior = await askFacts(live, false, ingress, origin, 1, files);
  assert.equal(prior.writer, "here");
  const next = await askFacts(live, false, ingress, origin, 2, files);
  assert.equal(next.writer, "here");
  const third = await askFacts(live, false, ingress, origin, 3, files);
  assert.equal(third.writer, "here");
  const renewed = { ...files };
  for (const name of ["bee-proxy.mjs", "writer_binding.py"]) renewed["source/deploy/bee-writer/" + name] = "newer " + name;
  const fourth = await askFacts(live, false, ingress, origin, 4, renewed);
  const changed = await askFacts({ ...paid, privateWriter: { ...privateWriter, playbackHash: "6".repeat(64) } }, false, ingress, origin, 2);
  await assert.rejects(askFacts(paid, false, ingress, origin), /hns_primary_live_refused/);
  await assert.rejects(askFacts(live, false, { ...ingress, writer: {} }, origin), /hns_primary_selection_invalid/);
  await assert.rejects(askFacts({ ...paid, privateWriter: { ...privateWriter, serviceIP: "192.0.2.4" } }, false, ingress, origin));
  const site = { id: "site-hns-test", serviceIP, serviceHash: privateWriter.serviceHash, playbackHash: privateWriter.playbackHash,
    feedOwner: privateWriter.feedOwner.slice(2), allowedOrigins: [origin] };
  const { stdout, stderr } = await run(python, ["-I", "-B", join(import.meta.dirname, "fixtures/private-live-upgrade.py"),
    base, JSON.stringify([prior, next, third, fourth, changed, site]), process.execPath]);
  t.diagnostic(stderr.trim());
  assert.equal(stdout.trim(), "writer checked before stop, upgrade, restart, rollback and identity change");
});

test("facts reports paid Live writer placement and Copy.release captures writer digests", async t => {
  const { base, askFacts } = await installedSite(t);
  const paid = {
    schema: "pirate.web2-live-policy/1", enabled: true, hostWallet: "0x" + "11".repeat(20),
    swarmNodeUrl: "https://writer.example", swarmGatewayUrl: "https://gateway.example",
    feedKeyFile: "/run/live/feed", paidOwner: "0x" + "22".repeat(20), gnosisRpcUrls: ["https://a.example", "https://b.example"],
  };
  const fixed = {
    schema: "pirate.web2-live-policy/1", enabled: true, hostWallet: "0x" + "11".repeat(20),
    swarmNodeUrl: "https://writer.example", swarmGatewayUrl: "https://gateway.example",
    feedKeyFile: "/run/live/feed", postageBatchId: "55".repeat(32),
  };
  const cases: [string, object | undefined, boolean, string | null][] = [
    ["no live", undefined, false, null],
    ["fixed live", fixed, false, null],
    ["paid writer here", paid, true, "here"],
    ["paid writer elsewhere", paid, false, "elsewhere"],
  ];
  for (const [label, live, beside, expected] of cases) {
    const facts = await askFacts(live, beside);
    assert.equal(facts.writer, expected, label);
    // Host.installed_facts validates the exact facts payload.
    const { stdout } = await run(python, ["-I", "-B", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import host
h = host.Host("site-1", "0" * 64)
raw = json.loads(sys.argv[2])
h.helper = lambda action, **_: raw
print(json.dumps(h.installed_facts("/service.json")["writer"]))`, parts, JSON.stringify(facts)]);
    assert.equal(JSON.parse(stdout), expected, label);
  }

  // Host.installed_facts rejects damaged or missing writer placement values.
  const paidFacts = await askFacts(paid, true);
  const { stdout: rejectedWriter } = await run(python, ["-I", "-B", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import base, host
h = host.Host("site-1", "0" * 64)
valid = json.loads(sys.argv[2])
bad = [{**valid, "writer": "other"}, {**valid, "writer": True}, {k: v for k, v in valid.items() if k != "writer"}]
reasons = []
for row in bad:
    h.helper = lambda action, _row=row, **_: _row
    try:
        h.installed_facts("/service.json")
        reasons.append("accepted")
    except base.Stop as stop:
        reasons.append(stop.reason)
print(json.dumps(reasons))`, parts, JSON.stringify(paidFacts)]);
  assert.deepEqual(JSON.parse(rejectedWriter), ["installed_facts_unexpected", "installed_facts_unexpected", "installed_facts_unexpected"]);

  // Copy.release records the five writer source digests from bootstrap-body.json, and Host.writer_running checks unit state and loopback TCP.
  const rel = join(base, "shipment");
  await mkdir(rel);
  const writerDigests = Object.fromEntries(
    ["bee-proxy.mjs", "viewer-pieces.mjs", "install-writer.py", "one_server.py", "writer_binding.py"]
      .map(name => ["source/deploy/bee-writer/" + name, sha256(name)]),
  );
  const body = JSON.stringify({ files: { "source/deploy/linux/web2-upgrade-approval-cli.ts": sha256("page"), ...writerDigests } });
  const manifest = JSON.stringify({ oci: { installedReleasePath: "/srv/new", imageId: "sha256:" + "1".repeat(64), planDirectory: "/plans" }, sourceHead: "a".repeat(40) });
  await writeFile(join(rel, "bootstrap-body.json"), body);
  await writeFile(join(rel, "release-build-manifest.json"), manifest);
  const shipment = JSON.stringify({
    files: {
      "bootstrap-body.json": { sha256: sha256(body), size: Buffer.byteLength(body) },
      "release-build-manifest.json": { sha256: sha256(manifest), size: Buffer.byteLength(manifest) },
    },
  });
  await writeFile(join(rel, "shipment.json"), shipment);
  const tcp = createTcpServer().listen(0, "127.0.0.1");
  await once(tcp, "listening");
  const { port } = tcp.address() as AddressInfo;
  try {
    const { stdout } = await run(python, ["-I", "-B", "-c", `
import json, sys
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0, sys.argv[1])
import base, host, prepare
h = SimpleNamespace(work=None, release=sys.argv[3])
rel = prepare.Copy(h, Path(sys.argv[2])).release()
port = int(sys.argv[4])
host.WRITER_PORT = port
real, calls = host.Host("site-1", "0" * 64), []
def active(unit, name, seconds=None):
    calls.append([unit, name, seconds])
    return "active"
real.show = active
when_active = real.writer_running()
real.show = lambda unit, name, seconds=None: "inactive"
when_inactive = real.writer_running()
def timed_out(unit, name, seconds=None):
    raise base.Stop("command_timed_out", seconds=seconds)
real.show = timed_out
when_stop = real.writer_running()
def broken(unit, name, seconds=None):
    raise OSError("systemctl failed")
real.show = broken
when_oserror = real.writer_running()
print(json.dumps({
    "writerFiles": rel["writerFiles"],
    "listening": host.local_listening(port),
    "calls": calls,
    "active": when_active,
    "inactive": when_inactive,
    "stop": when_stop,
    "oserror": when_oserror,
}))`, parts, rel, sha256(shipment), String(port)]);
    const seen = JSON.parse(stdout);
    assert.deepEqual(seen.writerFiles, Object.fromEntries(
      ["bee-proxy.mjs", "viewer-pieces.mjs", "install-writer.py", "one_server.py", "writer_binding.py"].map(name => [name, sha256(name)])));
    assert.equal(seen.listening, true);
    assert.deepEqual(seen.calls, [["pirate-writer-proxy.service", "ActiveState", 5]]);
    assert.equal(seen.active, true);
    assert.equal(seen.inactive, false);
    assert.equal(seen.stop, false);
    assert.equal(seen.oserror, false);
  } finally {
    await new Promise<void>(resolve => tcp.close(() => resolve()));
  }
  const { stdout: afterClose } = await run(python, ["-I", "-B", "-c", `
import json, sys
sys.path.insert(0, sys.argv[1])
import host
port = int(sys.argv[2])
host.WRITER_PORT = port
real = host.Host("site-1", "0" * 64)
real.show = lambda unit, name, seconds=None: "active"
print(json.dumps({"listening": host.local_listening(port), "activeClosed": real.writer_running()}))`, parts, String(port)]);
  assert.deepEqual(JSON.parse(afterClose), { listening: false, activeClosed: false });
});

test("printed writer update and repeat commands run literally against a private release folder", async t => {
  const base = await folder(t);
  const privateRelease = join(base, "private-release");
  const tree = join(base, "tree/release/source/deploy/bee-writer");
  const unpackDir = join(base, "empty-unpack");
  const fakeBin = join(base, "bin");
  const sudoLog = join(base, "sudo.jsonl");
  const writerTrace = join(base, "writer-trace.json");
  await mkdir(privateRelease, { mode: 0o700 });
  await mkdir(tree, { recursive: true });
  await mkdir(unpackDir, { mode: 0o700 });
  await mkdir(fakeBin, { mode: 0o755 });

  const standInInstaller = [
    "import json, os, sys",
    "from pathlib import Path",
    'assert os.environ.get("FAKE_SUDO") == "1", "installer must run under sudo"',
    'assert len(sys.argv) == 3 and sys.argv[1] == "/etc/pirate-writer/choices.json", sys.argv',
    "payload = Path(sys.argv[2])",
    'assert payload.is_dir(), f"bad payload: {sys.argv[2]!r}"',
    'files = sorted(p.name for p in payload.iterdir() if p.is_file())',
    'expected = ["bee-proxy.mjs", "install-writer.py", "one_server.py", "viewer-pieces.mjs", "writer_binding.py"]',
    "assert files == expected, (files, expected)",
    'Path(os.environ["WRITER_TRACE"]).write_text(json.dumps({"argv": sys.argv, "cwd": os.getcwd(), "files": files}))',
    'print(json.dumps({"status": "installed", "public": {}}))',
    "",
  ].join("\n");
  const writerContents: Record<string, string> = {
    "bee-proxy.mjs": "// new proxy\n",
    "viewer-pieces.mjs": "// new viewer\n",
    "install-writer.py": standInInstaller,
    "one_server.py": "# one server\n",
    "writer_binding.py": "# binding\n",
  };
  for (const [name, content] of Object.entries(writerContents)) {
    const filePath = join(tree, name);
    await writeFile(filePath, content);
    await chmod(filePath, 0o444);
  }
  await run("tar", ["-C", join(base, "tree"), "-cf", join(privateRelease, "release-primary.tar"), "release"]);
  await chmod(join(privateRelease, "release-primary.tar"), 0o600);
  await chmod(privateRelease, 0o700);
  const expectedDigests = Object.fromEntries(Object.entries(writerContents).map(([name, content]) => [name, sha256(content)]));

  // Stand-in sudo and tar: plain tar fails with Permission denied against the private 0700/0600 folder;
  // only commands invoked via sudo may unpack the archive, run the unpacked installer, or repeat the upgrade CLI.
  const realTar = (await run("/bin/sh", ["-c", "command -v tar"])).stdout.trim();
  await writeFile(join(fakeBin, "tar"), [
    "#!/usr/bin/python3",
    "import os, sys",
    'if os.environ.get("FAKE_SUDO") != "1":',
    '    sys.stderr.write("tar: Permission denied\\n")',
    "    sys.exit(2)",
    'os.execv(os.environ["REAL_TAR"], ["tar", *sys.argv[1:]])',
    "",
  ].join("\n"), { mode: 0o755 });
  await writeFile(join(fakeBin, "sudo"), [
    "#!/usr/bin/python3",
    "import json, os, sys",
    "args = sys.argv[1:]",
    'with open(os.environ["SUDO_LOG"], "a") as f:',
    '    f.write(json.dumps(args) + "\\n")',
    'env = {**os.environ, "FAKE_SUDO": "1"}',
    'if args and args[0] == "tar":',
    '    os.execve(os.environ["REAL_TAR"], ["tar", *args[1:]], env)',
    'if len(args) >= 4 and args[0] == "/usr/bin/python3" and args[3] == "install-writer.py":',
    "    os.execve(args[0], args, env)",
    'if len(args) >= 4 and args[0] == "/usr/bin/python3" and args[3].endswith("web2-upgrade-host-cli.py"):',
    "    sys.exit(0)",
    'sys.stderr.write(f"unexpected sudo command: {args!r}\\n")',
    "sys.exit(99)",
    "",
  ].join("\n"), { mode: 0o755 });

  // Trigger the real refusal JSON printed by web2-upgrade-host-cli.py + host.py + machine.py.
  const digest = "0".repeat(64);
  const emitted = await run(python, ["-I", "-B", "-c", `
import importlib.util, io, json, sys
from pathlib import Path
from unittest import mock
spec = importlib.util.spec_from_file_location("cli", sys.argv[1])
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)
sys.path.insert(0, str(Path(sys.argv[1]).parent / "web2-upgrade-host"))
import host, owner
release_dir, digest, expected, empty_lib = Path(sys.argv[2]), sys.argv[3], json.loads(sys.argv[4]), Path(sys.argv[5])
class StubHost(host.Host):
    def open(self): self.done = {"facts": {"stateRoot": "/", "writer": "here"}, "release": {"root": "/srv/new", "writerFiles": expected}}
    def unlock(self): pass
    def clear_copies(self): pass
    def hold_updates(self, begun=False): pass
    def active(self, unit): return True
    def stage(self): return "ready"
class StubOwner:
    def __init__(self, h, folder): self.h, self.folder = h, folder
    def all(self, ask=False, speech_units=None): self.h.check_writer(self.folder)
err_out = io.StringIO()
with (mock.patch.object(host, "Host", StubHost), mock.patch.object(owner, "Approved", StubOwner),
      mock.patch.object(host, "WRITER_LIB", empty_lib), mock.patch.object(cli, "point"),
      mock.patch.object(cli.signal, "signal"), mock.patch("sys.stderr", err_out)):
    code = cli.upgrade(release_dir, digest, {"--check"}, "site")
assert code == 1, code
sys.stdout.write(err_out.getvalue())`, join(linux, "web2-upgrade-host-cli.py"), privateRelease, digest, JSON.stringify(expectedDigests), join(base, "missing-lib")]);

  // Extract the printed commands verbatim from the raw JSON line as a person copies them (no JSON unescaping).
  const rawLine = emitted.stdout.trim();
  const parsed = JSON.parse(rawLine) as { error: string; command: string; repeat: string; next: string };
  assert.equal(parsed.error, "live_writer_outdated");
  const rawCommand = rawLine.match(/"command": "((?:[^"\\]|\\.)*)"/)?.[1];
  const rawRepeat = rawLine.match(/"repeat": "((?:[^"\\]|\\.)*)"/)?.[1];
  assert.equal(rawCommand, parsed.command, "printed command must contain no JSON-escaped quotes");
  assert.equal(rawRepeat, parsed.repeat, "printed repeat must contain no JSON-escaped quotes");
  assert(rawCommand && !rawCommand.includes('"'), "printed command has no quotation marks inside");
  assert(rawRepeat && rawRepeat.startsWith("sudo "), "printed repeat starts with sudo");

  const env = { PATH: `${fakeBin}:${process.env.PATH}`, REAL_TAR: realTar, SUDO_LOG: sudoLog, WRITER_TRACE: writerTrace };
  // Plain tar without sudo fails on the private folder; the raw printed update command runs verbatim in the separate empty folder.
  await assert.rejects(run("/bin/sh", ["-c", rawCommand.replace("sudo tar ", "tar ")], { cwd: unpackDir, env }), /Permission denied/);
  const updateOut = await run("/bin/sh", ["-c", rawCommand], { cwd: unpackDir, env });
  assert(updateOut.stdout.includes('"status": "installed"'));
  assert(parsed.next.includes('"status": "installed"'));
  const trace = JSON.parse(await readFile(writerTrace, "utf8")) as { argv: string[]; cwd: string; files: string[] };
  assert.deepEqual(trace.argv, ["install-writer.py", "/etc/pirate-writer/choices.json", "."]);
  assert.equal(trace.cwd, unpackDir);
  assert.deepEqual(await readdir(privateRelease), ["release-primary.tar"], "private release folder stays untouched");
  assert.equal((await stat(privateRelease)).mode & 0o777, 0o700);
  assert.equal((await stat(join(privateRelease, "release-primary.tar"))).mode & 0o777, 0o600);

  // Running the raw printed repeat command verbatim uses sudo with the preserved --check option.
  await run("/bin/sh", ["-c", rawRepeat], { cwd: unpackDir, env });
  const sudoCalls = (await readFile(sudoLog, "utf8")).trim().split("\n").map(line => JSON.parse(line) as string[]);
  assert.equal(sudoCalls.length, 3);
  assert.equal(sudoCalls[0]![0], "tar");
  assert.equal(sudoCalls[1]![3], "install-writer.py");
  assert.equal(sudoCalls[1]![5], ".");
  assert(sudoCalls[2]![3]!.endsWith("web2-upgrade-host-cli.py"));
  assert(sudoCalls[2]!.includes("--check"));
  assert(sudoCalls[2]!.includes("--site"));
});
