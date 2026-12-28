import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { hash } from "../deploy/linux/backend-state.ts";
import { plantForeignStages, STAGE_MARKER } from "./fixtures/stage-leftovers.ts";
import { restoreWritable } from "./fixtures/web2-upgrade-installation.ts";

const run = promisify(execFile);
const program = join(import.meta.dirname, "../deploy/linux/web2-host-setup-cli.py");
const GIB = 1024 ** 3;

/** The real program up to its first change, the service account. Only the
 * filesystems are invented: each folder has a device and free bytes. */
const DRIVER = `
import importlib.util, json, os, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location("setup", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
base, way, given = Path(sys.argv[2]), sys.argv[3], json.loads(sys.argv[4])
class Machine(m.Host):
    updates = type(m.Host.updates)(base / "system")
    setup, keys, library, runtime = base / "s", base / "k", base / "lib", base / "run"
    docker, docker_data, containerd_data = str(base / "no-docker"), str(base / "docker"), str(base / "containerd")
    mountinfo = base / "mountinfo"
    def run(self, argv, **options):
        if way == "tools": return super().run(argv, **options)
        assert not self.setup.exists()
        assert argv[0] == "/usr/bin/systemctl" and argv[2:] == ["fstrim.timer"]
        if way == "unknown": raise OSError()
        if argv[1] == "is-enabled": return (1, "disabled") if way == "off" else (0, "enabled")
        assert argv[1] == "is-active"
        return 0, "active"
    def check(self): pass
    def own(self, path): pass
    def identity(self): return {}
    def account(self, name, home): raise m.Stop("reached_first_change")
    def space(self, path):
        real = super().space(path)
        assert real[0] == os.stat(base).st_dev and real[1] > 0  # No folder exists yet.
        return tuple(given[next(k for k in ("s", "k", "lib", "release", "state", "docker", "containerd") if Path(path).is_relative_to(base / k))])
choices = {"hostname": "a.example", "serverIpv4": "203.0.113.10", "features": [], "drawingSender": False, "serviceUser": "pirate", "ports": {},
    "shipment": {"directory": str(base / "shipment"), "sha256": sys.argv[5]}}
if way == "return": choices["returning"] = {"directory": str(base / "opened"), "copySha256": "a" * 64}
if way == "tools":
    setup = m.Setup(Machine(), choices)
    try: print(json.dumps({"tools": setup.tools()}))
    except m.Stop as stop: print(json.dumps(stop.report))
    sys.exit()
m.load_choices = lambda path: choices
sys.exit(m.main(["choices", *([] if way == "return" else ["--without-comments"])], Machine()))
`;

async function host(t: TestContext, sizes = { archive: GIB, image: 2 * GIB }) {
  const base = await mkdtemp(join(tmpdir(), "space-")), shipment = join(base, "shipment");
  t.after(async () => {
    await restoreWritable(base);
    await rm(base, { recursive: true, force: true });
  });
  await mkdir(shipment);
  const put = async (name: string, value: object) => {
    const text = JSON.stringify(value);
    await writeFile(join(shipment, name), text);
    return { size: text.length, sha256: hash(text) };
  };
  // Only the three small files are read here. The large ones are named by size.
  const large = (size: number) => ({ size, sha256: "0".repeat(64) });
  const { sha256 } = await put("shipment.json", { schema: "pirate.web2-release-shipment/1", files: {
    "release-primary.tar": large(sizes.archive), "image.tar": large(sizes.image), "web2-release-shipment-cli.py": large(1),
    "bootstrap-body.json": await put("bootstrap-body.json", { root: join(base, "release/gen1") }),
    "release-build-manifest.json": await put("release-build-manifest.json", { oci: { planDirectory: join(base, "state/plans") } }),
  } });
  const start = async (way: string, space: object) => {
    const done = await run("/usr/bin/python3", ["-I", "-B", "-c", DRIVER, program, base, way, JSON.stringify(space), sha256])
      .then(o => ({ ...o, code: 0 }), (e: { stdout: string; stderr: string; code: number }) => e);
    const rows = done.stdout.trim().split("\n").filter(Boolean).map(row => JSON.parse(row));
    return { rows, space: rows.flatMap(row => row.space ?? []) as string[], error: done.stderr ? JSON.parse(done.stderr) : undefined };
  };
  return { base, start };
}
const passed = { error: "reached_first_change" };
const remedy = "Free or add space on each filesystem listed, then run the same command again. This run started no step.";

test("the writer beside the site leaves what setup then asks for", async t => {
  // The release of 24 December 2026.
  const { start } = await host(t, { archive: 541378560, image: 769273344 });
  const { stdout } = await run("/usr/bin/python3", ["-I", "-B", "-c",
    "import sys; sys.path.insert(0, sys.argv[1]); import one_server; print(one_server.site_room(False))", join(import.meta.dirname, "../deploy/bee-writer")]);
  const left = Number(stdout);
  const oneDisk = (free: number) => Object.fromEntries(["s", "k", "lib", "release", "state", "docker", "containerd"].map(name => [name, [1, free]]));
  assert.deepEqual((await start("clean", oneDisk(left))).error, passed);
  assert.equal((await start("clean", oneDisk(left - 2 * GIB))).error.error, "disk_space_insufficient");
});

test("setup warns once before changes for discard on site and Docker filesystems only", async t => {
  for (const way of ["on", "off", "unknown", "clean"]) {
    const { base, start } = await host(t);
    const options = way === "clean" ? "nodiscard" : "discard";
    await writeFile(join(base, "mountinfo"), [
      "1 0 0:1 / / rw - ext4 /dev/root rw,nodiscard",
      `2 1 0:2 / /site rw - ext4 /dev/site rw,${options},errors=remount-ro`,
      `3 1 0:3 / /images rw - xfs /dev/images rw,${options}`,
      "4 1 0:4 / /other rw - ext4 /dev/other rw,discard",
    ].join("\n"));
    const space = Object.fromEntries(Object.entries({ s: 1, k: 1, lib: 1, release: 2, state: 2, docker: 3, containerd: 3 })
      .map(([name, device]) => [name, [device, 100 * GIB]]));
    const result = await start(way, space);
    assert.deepEqual(result.error, passed);
    const warnings = result.rows.filter(row => row.warning);
    assert.equal(warnings.length, way === "clean" ? 0 : 1);
    if (way === "clean") continue;
    assert.match(warnings[0].warning, /discard/);
    assert.deepEqual(warnings[0].mounts, ["/site", "/images"]);
    assert.equal(warnings[0].fstrimTimer, way === "unknown" ? "unknown" : way === "off" ? "disabled, active" : "enabled, active");
    assert.equal(warnings[0].remedy, "Remove only discard from the options for the listed mounts in /etc/fstab, then reboot during maintenance.");
  }
});

test("setup names the boot mounts that can keep the server from starting, and changes nothing there", async t => {
  const image = "LABEL=root / ext4 discard,errors=remount-ro 0 1\nLABEL=BOOT /boot ext4 defaults 0 2\nLABEL=UEFI /boot/efi vfat umask=0077 0 1\n";
  const safe = "nofail,x-systemd.device-timeout=10s";
  for (const [fstab, mounts] of [
    [image, ["/boot", "/boot/efi"]],
    [image.replace("defaults", "defaults," + safe), ["/boot/efi"]],
    [image.replace("defaults", "defaults,nofail").replace("0077", "0077," + safe), ["/boot"]],
    [image.replace("defaults", safe).replace("0077", "0077," + safe), null],
    ["#LABEL=BOOT /boot ext4 defaults 0 2\nLABEL=UEFI /boot/efi vfat noauto 0 1\n/dev/x /data ext4 defaults 0 2\nbroken\n", null],
  ] as const) {
    const { base, start } = await host(t);
    await mkdir(join(base, "system/etc"), { recursive: true });
    await writeFile(join(base, "system/etc/fstab"), fstab);
    const space = Object.fromEntries(["s", "k", "lib", "release", "state", "docker", "containerd"].map(name => [name, [1, 100 * GIB]]));
    const result = await start("clean", space);
    assert.deepEqual(result.error, passed);
    const warnings = result.rows.filter(row => row.warning);
    assert.deepEqual(warnings.map(row => row.mounts), mounts ? [mounts] : []);
    if (mounts) assert.match(warnings[0].remedy, /nofail,x-systemd\.device-timeout=10s/);
    assert.equal(await readFile(join(base, "system/etc/fstab"), "utf8"), fstab);
  }
});

// Ways this check can fail:
// 1. It runs after something has changed, or not at all when setup continues.
// 2. A filesystem is missed, or folders that share one are each compared alone.
// 3. The operator cannot see how much is free, needed or missing.
test("setup prints free and required space for each filesystem and refuses a short one before any change", async t => {
  const { base, start } = await host(t), at = (...names: string[]) => names.map(name => join(base, name)).join(", ");
  const site = at("s/a-example"), keys = at("k/a-example"), library = at("lib/a-example");
  const one = (free: number) => Object.fromEntries(["s", "k", "lib", "release", "state", "docker", "containerd"].map(name => [name, [1, free]]));
  const all = [site, at("release/gen1", "state"), keys, library, at("docker", "containerd")].join(", ");

  // Shipment 3, tools 1, release 1, image 4 and 13 to spare. The image counts once.
  const short = await start("main", one(21.5 * GIB));
  assert.deepEqual(short.space, [all + ": 21.5 GiB free, 22.0 GiB required"]);
  assert.deepEqual(short.error, { error: "disk_space_insufficient", filesystems: [all + ": 21.5 GiB free, 22.0 GiB required, 512 MiB short"], remedy });
  assert.deepEqual(await readdir(base), ["shipment"]);

  const apart = { s: [1, 100 * GIB], k: [1, 100 * GIB], lib: [1, 100 * GIB], release: [2, 100 * GIB], state: [3, 100 * GIB],
    docker: [4, 100 * GIB], containerd: [5, 100 * GIB] };
  const needs = { s: ["17.0", [site, keys, library].join(", ")], release: ["14.0", at("release/gen1")], state: ["13.0", at("state")],
    docker: ["17.0", at("docker")], containerd: ["17.0", at("containerd")] } as const;
  for (const [name, [size, folders]] of Object.entries(needs)) {
    const refused = await start("main", { ...apart, [name]: [apart[name as keyof typeof apart][0], GIB],
      ...(name === "s" ? { k: [1, GIB], lib: [1, GIB] } : {}) });
    assert.equal(refused.space.length, 5);
    assert.deepEqual(refused.error, { error: "disk_space_insufficient",
      filesystems: [`${folders}: 1.0 GiB free, ${size} GiB required, ${Number(size) - 1}.0 GiB short`], remedy });
    assert.deepEqual(await readdir(base), ["shipment"], name);
  }

  const enough = await start("main", apart);
  assert.deepEqual(enough.space, Object.values(needs).map(([size, folders]) => `${folders}: 100.0 GiB free, ${size} GiB required`));
  assert.deepEqual(enough.error, passed);
  // A setup that continues is checked again, still before its next change.
  const journal = join(base, "s/a-example/steps.json"), saved = await readFile(journal, "utf8");
  assert.equal((await start("main", one(GIB))).error.error, "disk_space_insufficient");
  assert.equal(await readFile(journal, "utf8"), saved);
  assert.deepEqual((await start("main", one(22.1 * GIB))).error, passed);
  // Nothing large is left to write once the release is installed.
  await writeFile(journal, JSON.stringify({ ...JSON.parse(saved), install: true }));
  const later = await start("main", one(0));
  assert.deepEqual([later.space, later.error], [[], passed]);
});

test("a community that comes back needs room for its media a second time, until it is in place", async t => {
  const { base, start } = await host(t), media = join(base, "opened/state/data/objects");
  await mkdir(media, { recursive: true });
  const space = (state: number) => ({ s: [1, 100 * GIB], k: [1, 100 * GIB], lib: [1, 100 * GIB], release: [2, 100 * GIB], state: [3, state],
    docker: [4, 100 * GIB], containerd: [5, 100 * GIB] });
  assert.equal((await start("return", space(17 * GIB))).error.error, "community_return_copy_incomplete");
  const folder = join(base, "opened/state/service/service-secrets");
  const policy = JSON.stringify({ bindingPolicy: { body: { ingress: { tls: { kind: "local-fixture-ca" } } } } });
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "backend.json"), policy);
  // The space check counts every file. Keep the opened copy exactly four GiB.
  await writeFile(join(media, "song"), "");
  await truncate(join(media, "song"), 4 * GIB - Buffer.byteLength(policy));
  const row = `${join(base, "state")}: 16.0 GiB free, 17.0 GiB required`;
  assert.deepEqual((await start("return", space(16 * GIB))).error, { error: "disk_space_insufficient", filesystems: [row + ", 1.0 GiB short"], remedy });
  assert.deepEqual((await start("return", space(17 * GIB))).error, passed);
  // Placed, and the opened copy is gone.
  const journal = join(base, "s/a-example/steps.json");
  await writeFile(journal, JSON.stringify({ ...JSON.parse(await readFile(journal, "utf8")), returned: {} }));
  await rm(join(base, "opened"), { recursive: true });
  assert.deepEqual((await start("return", space(13 * GIB))).error, passed);
});

test("the tools step removes a marked folder that an interrupted run left, and no other folder", async t => {
  const { base, start } = await host(t), site = join(base, "s/a-example"), inbox = join(site, "inbox"), tree = join(base, "tree");
  await mkdir(inbox, { recursive: true });
  for (const name of ["source", "toolchain"]) {
    await mkdir(join(tree, "release", name), { recursive: true });
    await writeFile(join(tree, "release", name, "file"), name);
    await chmod(join(tree, "release", name), 0o555); // As in a sealed release.
  }
  await writeFile(join(tree, "release/migration-plan.json"), "{}");
  const pack = (...names: string[]) => run("/usr/bin/tar", ["-cf", join(inbox, "release-primary.tar"), "-C", tree, ...names]);

  // The archive ends early, so tar fails with most of the tools unpacked.
  await pack("release/source", "release/toolchain");
  assert.equal((await start("tools", {})).rows[0].error, "command_failed");
  const [left] = (await readdir(site)).filter(name => name.startsWith("tools-"));
  assert((await lstat(join(site, left!, "release/source/file"))).isFile());
  const marker = await lstat(join(site, left!, STAGE_MARKER));
  assert.deepEqual([marker.isFile(), marker.mode & 0o7777], [true, 0o600]);
  assert.equal(JSON.parse(await readFile(join(site, left!, STAGE_MARKER), "utf8")).kind, "host-setup-tools");
  const foreign = plantForeignStages(site, join(base, "outside"), "tools-", "host-setup-tools");

  await pack("release/source", "release/toolchain", "release/migration-plan.json");
  const { tools } = (await start("tools", {})).rows[0];
  const made = tools.slice(site.length + 1, -"/release".length);
  assert.equal(await readFile(join(tools, "migration-plan.json"), "utf8"), "{}");
  assert.deepEqual((await readdir(site)).sort(), [...foreign.names, "inbox", made].sort());
  foreign.assertIntact();
});

const retrySpace = join(import.meta.dirname, "fixtures/web2-host-setup-space.py");
for (const source of ["directory", "url"]) {
  for (const [stage, layout] of [["inbox", "one volume"], ["incoming", "split volumes"], ["incoming.partial", "one volume"]] as const) {
    test(`shipment retry space reuses intact ${source} files in ${stage} on ${layout}`, async () => {
      await run("/usr/bin/python3", ["-I", "-B", retrySpace, source, stage, "intact"]);
    });
  }
}

for (const [source, stage, check, reason] of [
  ["directory", "inbox", "short", "one byte below the reserve"],
  ["url", "incoming.partial", "short", "one byte short for the missing file"],
  ["directory", "incoming", "other", "a short image volume despite spare setup space"],
  ["url", "inbox", "link", "a linked image"],
  ["directory", "incoming", "digest", "a changed image of the right size"],
  ["url", "incoming.partial", "part", "an unverified download"],
] as const) {
  test(`shipment retry space refuses ${reason}`, async () => {
    await run("/usr/bin/python3", ["-I", "-B", retrySpace, source, stage, check]);
  });
}
