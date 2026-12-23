import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { plantForeignStages, STAGE_MARKER } from "./fixtures/stage-leftovers.ts";

// Ways the importer could lose or expose a release, each covered below:
// a reader finds staged files at the release path; tampered bytes get synced and
// published; the filesystem sync is skipped, too early, unsupported or its error
// is swallowed; a failed rename or parent sync is reported as success; the
// process dies at any of those steps and leaves a partial release behind.
const receiver = "web2-release-shipment-cli.py";
const faults = resolve("test/fixtures/web2-importer-faults.py");
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const pin = (path: string) => sha(readFileSync(path));
const mapHash = (map: Record<string, string>) => sha(JSON.stringify(map, Object.keys(map).sort()));
const put = (path: string, data: unknown) => {
  writeFileSync(path, JSON.stringify(data) + "\n", { mode: 0o600 });
  return pin(path);
};
const tar = (base: string, output: string, ...names: string[]) => {
  execFileSync("/usr/bin/tar", ["--format=gnu", "--sort=name", "--owner=0", "--group=0",
    "--numeric-owner", "--mtime=@0", "-cf", output, "-C", base, ...names]);
  chmodSync(output, 0o600);
};
function cleanup(path: string) {
  if (lstatSync(path).isDirectory()) {
    chmodSync(path, 0o700);
    for (const name of readdirSync(path)) cleanup(join(path, name));
  }
  rmSync(path, { recursive: true });
}
function privateRoot() {
  let parent = tmpdir();
  // The receiver refuses root. Same identity rules as web2-release-shipment.test.ts.
  if (process.getuid!() === 0) {
    const caller = { uid: Number(process.env.SUDO_UID), gid: Number(process.env.SUDO_GID) };
    const checkout = lstatSync(dirname(import.meta.dirname));
    const account = [caller, checkout].find(({ uid, gid }) =>
      Number.isSafeInteger(uid) && uid > 0 && Number.isSafeInteger(gid) && gid > 0) ?? { uid: 65534, gid: 65534 };
    process.setgroups!([]);
    process.setgid!(account.gid);
    process.setuid!(account.uid);
  }
  if (parent.includes(".") && process.env.TEST_SHARD &&
      process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/pirate-root-tests.")) parent = dirname(parent);
  return mkdtempSync(join(parent, "d-"));
}

type Event = { call: string; published: boolean; path?: string; files?: number; sealed?: boolean;
  parentMode?: number; syncTargetOpen?: boolean; source?: string; target?: string };

function fixture(t: TestContext, tamper = false) {
  const base = privateRoot();
  t.after(() => cleanup(base));
  const parent = join(base, "releases"), root = join(parent, "gen1"), plan = join(base, "configuration");
  const inbox = join(base, "inbox"), release = join(base, "tree", "release"), image = join(base, "image");
  for (const dir of [parent, inbox, image]) mkdirSync(dir, { mode: 0o700 });
  const files: Record<string, string> = {}, sources: Record<string, string> = {}, modes: Record<string, string> = {};
  for (const path of ["workerd", "full-launch.mjs", "migration-plan.json", "toolchain/ca-certificates.crt",
    "toolchain/node", "toolchain/node_modules/tsx/dist/loader.mjs", "source/backend.ts", "source/package-lock.json",
    "source/deploy/linux/web2-service-boot.ts", "source/deploy/linux/web2-service.ts"]) {
    const file = join(release, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, path);
    files[path] = sha(path);
    if (path.startsWith("source/")) sources[path.slice(7)] = files[path];
    modes[path] = path === "source/backend.ts" ? "0400" : ["toolchain/node", "workerd"].includes(path) ? "0555" : "0444";
    // The last archive member, so every other file is already staged.
    if (tamper && path === "workerd") writeFileSync(file, "Workerd");
    chmodSync(file, parseInt(modes[path], 8));
  }
  for (const dir of [release, ...readdirSync(release, { recursive: true, encoding: "utf8" }).map((p) => join(release, p))])
    if (lstatSync(dir).isDirectory()) chmodSync(dir, 0o555);
  const archive = join(inbox, "release-primary.tar");
  tar(join(base, "tree"), archive, "release");
  const config = { User: "1000:1000", Entrypoint: [root + "/toolchain/node"],
    Cmd: [root + "/full-launch.mjs", plan + "/web2-launch.json"] };
  const imageId = put(join(image, "config.json"), { architecture: "amd64", os: "linux", config });
  writeFileSync(join(image, "layer.tar"), "layer");
  put(join(image, "manifest.json"), [{ Config: "config.json", RepoTags: null, Layers: ["layer.tar"] }]);
  tar(image, join(inbox, "image.tar"), "manifest.json", "config.json", "layer.tar");
  const Id = "sha256:" + imageId;
  const identity = { sourceHead: "1".repeat(40), sourceTree: "2".repeat(40) };
  const digests = { artifactDigest: "0x" + mapHash(files), sourceDigest: "0x" + mapHash(sources) };
  const boot = { schema: "pirate.linux-web2-bootstrap-release/1", root, sourceRoot: root + "/source", ...identity, imageId: Id,
    execution: { node: "toolchain/node", nodeSha256: files["toolchain/node"], nodeVersion: "v24.18.1",
      loader: "toolchain/node_modules/tsx/dist/loader.mjs", tsxVersion: "4.20.6", backend: "source/backend.ts" },
    files, sourceHashes: sources, ...digests };
  put(join(inbox, "bootstrap-body.json"), boot);
  put(join(inbox, "release-build-manifest.json"), {
    schema: "pirate.linux-web2-release-build-manifest/1", profile: "web2-first-song/1", ...identity, ...digests,
    fileModesDigest: mapHash(modes), migrationPlanSha256: files["migration-plan.json"],
    lockfiles: { root: files["source/package-lock.json"] },
    reproducibleBuild: { normalizedBuildInputsIdentical: true, archiveBytesIdentical: true,
      primaryArchiveSha256: pin(archive), pairedArchiveSha256: pin(archive), fileCount: Object.keys(files).length },
    oci: { executed: true, mode: "build-and-smoke", caSmokePassed: true, qualification: "OCI_BUILD_AND_CA_SMOKE_PASSED",
      uid: 1000, gid: 1000, imageId: Id, installedReleasePath: root, planDirectory: plan },
  });
  copyFileSync(resolve("deploy/linux", receiver), join(inbox, receiver));
  chmodSync(join(inbox, receiver), 0o600);
  const shipment = put(join(inbox, "shipment.json"), { schema: "pirate.web2-release-shipment/1",
    files: Object.fromEntries(readdirSync(inbox).map((name) =>
      [name, { size: lstatSync(join(inbox, name)).size, sha256: pin(join(inbox, name)) }])) });
  const run = "/run/fixture-runtime", installationId = "fixture";
  const provision = join(base, "provision.json"), inspect = join(base, "inspect.json");
  put(inspect, { Id, Os: "linux", Architecture: "amd64", ...config });
  put(provision, { schema: "pirate.linux-web2-host-provision/1", installationId, bootstrapBody: boot,
    directories: { bindingDirectory: plan, nativeRuntimeDirectory: run },
    bindingPolicyBody: { schema: "pirate.web2-runtime-binding-policy/1", generation: 1, installationId,
      bindingDirectory: plan, nativeRuntimeDirectory: run,
      bootstrapArtifactDigest: boot.artifactDigest, bootstrapSourceDigest: boot.sourceDigest,
      graph: { installationId, releaseRoot: root, stateRoots: { configuration: plan }, schemaPath: root + "/workerd.capnp",
        migrationPlanFile: root + "/migration-plan.json", listenAddress: "0.0.0.0:8443" },
      target: { installationId, allowedWritableRoots: [run], containers: [{ key: "application", roles: ["application"],
        imageId: Id, user: config.User, argv: [...config.Entrypoint, ...config.Cmd],
        mounts: [{ source: plan, target: plan, readOnly: true }, { source: run, target: run, readOnly: false }],
        ports: [{ ip: "127.0.0.1", host: 18443, container: 8443 }] }] },
      ingress: { upstream: "https://127.0.0.1:18443" } } });
  const args = (action: string) => [action, inbox, shipment, provision, pin(provision), inspect, pin(inspect)];
  const spawn = (argv: string[]) => spawnSync("/usr/bin/python3", ["-I", "-B", ...argv],
    { cwd: base, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
  let runs = 0;
  return {
    base, parent, root, files, modes,
    /** An import that starts while another process holds the import lock. */
    whileLocked: () => spawnSync("/usr/bin/flock", ["-n", parent, "/usr/bin/python3", "-I", "-B", join(inbox, receiver), ...args("import")],
      { cwd: base, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } }),
    /** The copy that `community-upgrade` makes, by a program that calls it. */
    place: (program: string) => spawn(["-c", program, resolve("deploy/linux/web2-upgrade-host"), inspect,
      inbox, shipment, pin(join(inbox, receiver))]),
    /** The unwrapped command an operator runs. */
    cli: (action: string) => spawn([join(inbox, receiver), ...args(action)]),
    importWith(fault: string) {
      const log = join(base, `events-${runs++}`);
      const result = spawn([faults, join(inbox, receiver), fault, root, log, ...args("import")]);
      const events: Event[] = readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      return { ...result, events, calls: events.map((event) => event.call) };
    },
  };
}
type Fixture = ReturnType<typeof fixture>;

function assertUnpublished(f: Fixture, events: Event[]) {
  assert(!existsSync(f.root), "nothing may exist at the release path");
  assert(events.every((event) => !event.published));
  for (const name of readdirSync(f.parent)) assert.match(name, /^\.shipment-/);
  assert.equal(lstatSync(f.parent).mode & 0o777, 0o700);
}
function assertComplete(f: Fixture) {
  const found = readdirSync(f.root, { recursive: true, encoding: "utf8" }).filter((p) => lstatSync(join(f.root, p)).isFile());
  assert.deepEqual(found.sort(), Object.keys(f.files).sort());
  for (const path of found) {
    assert.equal(pin(join(f.root, path)), f.files[path]);
    assert.equal(lstatSync(join(f.root, path)).mode & 0o7777, parseInt(f.modes[path], 8));
  }
}

test("import publishes only after one filesystem sync of the complete sealed stage", (t) => {
  const f = fixture(t), count = Object.keys(f.files).length;
  const { status, stderr, stdout, events, calls } = f.importWith("none");
  assert.equal(status, 0, stderr);
  assert.equal(JSON.parse(stdout).fileCount, count);
  assert.deepEqual(calls, [...Array(count).fill("extract"), "syncfs", "rename", "fsync"]);
  // Writeback errors are only reliably reported on a descriptor that predates them.
  assert(events.slice(0, count).every((event) => event.syncTargetOpen));
  const [sync, rename, parentSync] = events.slice(-3);
  assert.deepEqual([sync.files, sync.sealed, sync.parentMode], [count, true, 0o700]);
  assert.equal(rename.source, sync.path);
  assert.equal(dirname(rename.source!), f.parent);
  assert.match(basename(rename.source!), /^\.shipment-/);
  assert.equal(rename.target, f.root);
  assert.equal(parentSync.path, f.parent);
  // A reader polling the path sees nothing until the rename returns.
  assert(events.slice(0, -1).every((event) => !event.published));
  assert(parentSync.published);
  assertComplete(f);
  assert.deepEqual(readdirSync(f.parent), ["gen1"]);
  assert.equal(f.cli("check").status, 0);
});

test("tampered bytes never reach the staging area, the sync or the release path", (t) => {
  const f = fixture(t, true);
  const { status, stderr, events } = f.importWith("none");
  assert.equal(status, 1);
  assert.match(stderr, /release_bytes_mismatch/);
  assert.deepEqual(events, []);
  assertUnpublished(f, events);
  assert.equal(f.cli("import").status, 1);
  assertUnpublished(f, []);
});

test("bytes that change inside the staging area are refused before the sync", (t) => {
  const f = fixture(t);
  const { status, stdout, stderr, events, calls } = f.importWith("corrupt-stage");
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /tree_bytes_mismatch/);
  assert.deepEqual(new Set(calls), new Set(["extract"]));
  assertUnpublished(f, events);
});

for (const [fault, message] of [["syncfs-EIO", /"errno": 5,/], ["syncfs-ENOSPC", /"errno": 28,/],
  ["syncfs-missing", /AttributeError/]] as const) {
  test(`${fault} refuses the import before publishing`, (t) => {
    const f = fixture(t);
    const { status, stdout, stderr, events, calls } = f.importWith(fault);
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, message);
    assert(!calls.includes("rename"));
    assertUnpublished(f, events);
    // The abandoned stage does not block a later attempt.
    assert.equal(f.importWith("none").status, 0);
    assertComplete(f);
  });
}

test("a kernel that hides syncfs writeback errors is refused before extraction", (t) => {
  const f = fixture(t);
  const { status, stderr, events } = f.importWith("old-kernel");
  assert.equal(status, 1);
  assert.match(stderr, /filesystem_sync_unsupported/);
  assert.deepEqual(events, []);
  assertUnpublished(f, events);
});

test("a failed rename leaves the release path absent", (t) => {
  const f = fixture(t);
  const { status, stdout, events, calls } = f.importWith("rename-EIO");
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.deepEqual(calls.slice(-2), ["syncfs", "rename"]);
  assertUnpublished(f, events);
});

test("a failed parent directory sync gives no receipt and leaves only a complete release", (t) => {
  const f = fixture(t);
  const { status, stdout, stderr, calls } = f.importWith("parent-fsync-EIO");
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /"errno": 5,/);
  assert.deepEqual(calls.slice(-3), ["syncfs", "rename", "fsync"]);
  assertComplete(f);
  assert.equal(f.cli("import").status, 1);
  assertComplete(f);
});

for (const point of ["extract", "before-syncfs", "after-syncfs"]) {
  test(`SIGKILL at ${point} leaves the release path absent`, (t) => {
    const f = fixture(t);
    const { signal, events } = f.importWith("kill-" + point);
    assert.equal(signal, "SIGKILL");
    assertUnpublished(f, events);
    assert.equal(readdirSync(f.parent).length, 1);
    assert.equal(f.importWith("none").status, 0);
    assertComplete(f);
  });
}

test("SIGKILL right after the rename leaves a complete, already synced release", (t) => {
  const f = fixture(t);
  const { signal, stdout, calls } = f.importWith("kill-after-rename");
  assert.equal(signal, "SIGKILL");
  assert.equal(stdout, "");
  assert.deepEqual(calls.slice(-2), ["syncfs", "rename"]);
  assertComplete(f);
  assert.equal(f.cli("check").status, 0);
});

// Ways the cleanup could fail:
// 1. An interrupted import leaves its copy for good, so retries fill the disk.
// 2. A folder that the importer did not make is removed, or a link is followed.
// 3. The stage of an import that is still running is removed.
// 4. The marker reaches the published release.
test("the next import removes the marked stage of a killed one and touches no other folder", (t) => {
  const f = fixture(t);
  assert.equal(f.importWith("kill-extract").signal, "SIGKILL");
  const [left] = readdirSync(f.parent);
  const marker = join(f.parent, left!, STAGE_MARKER), info = lstatSync(marker);
  assert.deepEqual([info.isFile(), info.mode & 0o7777, info.nlink], [true, 0o600, 1]);
  const { pid, createdAt, ...fixed } = JSON.parse(readFileSync(marker, "utf8"));
  assert.deepEqual(fixed, { schema: "pirate.stage-marker/1", kind: "release-shipment", directory: left, owner: process.getuid!() });
  assert(Number.isSafeInteger(pid) && Math.abs(Date.now() / 1000 - createdAt) < 600);
  // Sealed folders inside a stage are read-only.
  mkdirSync(join(f.parent, left!, "sealed/inner"), { recursive: true });
  for (const path of ["sealed/inner", "sealed"]) chmodSync(join(f.parent, left!, path), 0o555);
  const foreign = plantForeignStages(f.parent, join(f.base, "outside"), ".shipment-", "release-shipment");

  const { status, stderr } = f.cli("import");
  assert.equal(status, 0, stderr);
  assert.deepEqual(readdirSync(f.parent).sort(), [...foreign.names, "gen1"].sort());
  foreign.assertIntact();
  assertComplete(f);
});

for (const fault of ["corrupt-stage", "syncfs-ENOSPC", "rename-EIO", "old-kernel"]) {
  test(`an import that fails with ${fault} removes its own stage at once`, (t) => {
    const f = fixture(t);
    const foreign = plantForeignStages(f.parent, join(f.base, "outside"), ".shipment-", "release-shipment");
    assert.equal(f.importWith(fault).status, 1);
    assert.deepEqual(readdirSync(f.parent).sort(), [...foreign.names].sort());
    foreign.assertIntact();
  });
}

test("an import that starts during another one is refused and leaves the running stage alone", (t) => {
  const f = fixture(t);
  assert.equal(f.importWith("kill-extract").signal, "SIGKILL");
  const before = readdirSync(f.parent);
  const { status, stdout, stderr } = f.whileLocked();
  assert.deepEqual([status, stdout, stderr], [1, "", '{"error":"shipment_refused","code":"import_already_running"}\n']);
  assert.deepEqual(readdirSync(f.parent), before);
  assert.equal(f.cli("import").status, 0);
  assertComplete(f);
});

test("community-upgrade leaves no partial release behind when the disk is full or the copy is killed", (t) => {
  const f = fixture(t);
  assert.equal(f.importWith("kill-extract").signal, "SIGKILL");
  assert.equal(readdirSync(f.parent).length, 1);
  const foreign = plantForeignStages(f.parent, join(f.base, "outside"), ".shipment-", "release-shipment");
  const place = (full: boolean) => f.place(`
import errno, io, json, os, sys
sys.path.insert(0, sys.argv[1])
import account
os.umask(0o077)
real, left = os.fchmod, [3]
def fchmod(*args):
    left[0] -= 1
    if left[0] < 0:
        raise OSError(errno.ENOSPC, "full")
    return real(*args)
if ${full ? "True" : "False"}:
    os.fchmod = fchmod
sys.stdin = io.TextIOWrapper(io.BytesIO(open(sys.argv[2], "rb").read()))
print(json.dumps(account.child("place", *sys.argv[3:])))`);
  const failed = place(true);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /full/);
  assert.deepEqual(readdirSync(f.parent).sort(), [...foreign.names].sort());
  const { status, stderr } = place(false);
  assert.equal(status, 0, stderr);
  assert.deepEqual(readdirSync(f.parent).sort(), [...foreign.names, "gen1"].sort());
  foreign.assertIntact();
  assertComplete(f);
});
