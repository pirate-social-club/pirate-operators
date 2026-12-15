import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { verifyWeb2BootstrapRelease, type Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import { PINNED_WEB2_IMAGE_BASE, renderWeb2ImageRecipe } from "../deploy/linux/web2-release-build.ts";
import { packWeb2ReleaseShipment } from "../deploy/linux/web2-release-shipment.ts";

// Exercise the public transport boundary. The image and inspect projection are
// data fixtures. No image engine, installed code or private host input is used.
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const pin = (path: string) => sha(readFileSync(path));
const mapHash = (map: Record<string, string>) => sha(JSON.stringify(map, Object.keys(map).sort()));
const put = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(data) + "\n", { mode: 0o600 });
  return pin(path);
};
const receiver = "web2-release-shipment-cli.py";
const tar = (base: string, output: string, ...names: string[]) => {
  execFileSync("/usr/bin/tar", ["--format=gnu", "--sort=name", "--owner=0", "--group=0",
    "--numeric-owner", "--mtime=@0", "-cf", output, "-C", base, ...names]);
  chmodSync(output, 0o600);
};
function cleanup(dir: string) {
  if (!lstatSync(dir).isDirectory()) return;
  chmodSync(dir, 0o700);
  for (const file of readdirSync(dir)) cleanup(join(dir, file));
  rmSync(dir, { recursive: true });
}

function shipmentRoot() {
  let parent = tmpdir();
  // Root shards isolate each file in a process. As in the fresh-host test,
  // keep the checkout readable and use one identity for packing and both importers.
  if (process.getuid!() === 0) {
    const caller = { uid: Number(process.env.SUDO_UID), gid: Number(process.env.SUDO_GID) };
    const checkout = lstatSync(dirname(import.meta.dirname));
    const account = [caller, checkout].find(({ uid, gid }) =>
      Number.isSafeInteger(uid) && uid > 0 && Number.isSafeInteger(gid) && gid > 0
    ) ?? { uid: 65534, gid: 65534 };
    process.setgroups!([]);
    process.setgid!(account.gid);
    process.setuid!(account.uid);
    assert.equal(process.getuid!(), account.uid);
    assert.equal(process.getgid!(), account.gid);
    // The hosted shard owns a private, dotted mktemp directory. Create a
    // private sibling without changing permissions on either parent.
    if (parent.includes(".") && process.env.TEST_SHARD &&
        process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/pirate-root-tests.")) {
      parent = dirname(parent);
    }
  }
  assert(process.getuid!() > 0 && process.getgid!() > 0);
  assert.equal(process.geteuid!(), process.getuid!());
  assert.equal(process.getegid!(), process.getgid!());
  assert.match(parent, /^\/[A-Za-z0-9_/-]*$/, "shipment requires a dot-free temporary parent");
  return mkdtempSync(join(parent, "s-"));
}

test("paired shipment reaches the signed installed verifier without a checkout", async (t) => {
  const base = shipmentRoot();
  t.after(() => cleanup(base));
  assert.equal(lstatSync(base).mode & 0o777, 0o700);
  const root = join(base, "gen1"), plan = join(base, "configuration");
  const result = join(base, "result"), primary = join(base, "first"), paired = join(base, "second");
  const output = join(base, "shipment"), imageTar = join(base, "image.tar");
  const manifestPath = join(result, "release-build-manifest.json");
  const primaryTar = join(result, "release-primary.tar"), pairedTar = join(result, "release-paired.tar");
  const files: Record<string, string> = {}, sources: Record<string, string> = {}, modes: Record<string, string> = {};
  const stage = join(primary, "release");
  const paths = [
    "application.mjs", "queue.mjs", "maintenance.mjs", "database.worker.js", "bucket.worker.js",
    "object-entry.worker.js", "shared.worker.js", "zod.worker.js", "assets.worker.mjs", "asset-index.json",
    "egress-policy.worker.mjs", "deny.worker.mjs", "full-gateway.worker.mjs", "full-startup.worker.mjs",
    "selected-handler-observer.worker.mjs", "maintenance.bootstrap.mjs", "cold-reconcile.worker.mjs",
    "workerd", "workerd.capnp", "full-launch.mjs", "migration-plan.json", "toolchain/ca-certificates.crt",
    "toolchain/node", "toolchain/node_modules/tsx/dist/loader.mjs", "toolchain/node_modules/tsx/package.json",
    "wizard/index.html", "source/package.json", "source/package-lock.json", "source/backend.ts",
    "source/services/community-application.ts", "source/services/linux-community.ts",
    "source/packages/community/web2-native-business-binding.ts", "source/node_modules/example/index.js",
    "source/\uE000.ts", "source/\u{10000}.ts",
    ...["local-install-main", "local-installation", "web2-local-installation", "web2-launch",
      "web2-service", "web2-service-boot", "web2-runtime-binding", "web2-host-provision-cli"]
      .map((name) => "source/deploy/linux/" + name + ".ts"),
  ];
  const dirs = new Set<string>();
  for (const path of paths) {
    const p = join(stage, path);
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    for (let d = dirname(p); d !== primary; d = dirname(d)) dirs.add(d);
    writeFileSync(p, path === "source/package.json" ? '{"type":"module"}' :
      path.endsWith("tsx/package.json") ? '{"name":"tsx","version":"4.20.6"}' : path);
    files[path] = pin(p);
    if (path.startsWith("source/") && !path.includes("/node_modules/")) sources[path.slice(7)] = files[path];
    modes[path] = path === "source/backend.ts" ? "0400" :
      ["toolchain/node", "workerd"].includes(path) ? "0555" : "0444";
    chmodSync(p, parseInt(modes[path], 8));
  }
  for (const d of dirs) chmodSync(d, 0o555);
  mkdirSync(result, { mode: 0o700 });
  tar(primary, primaryTar, "release");
  copyFileSync(primaryTar, pairedTar);
  const identity = { sourceHead: "1".repeat(40), sourceTree: "2".repeat(40), profile: "web2-first-song/1" };
  const execution = { node: "toolchain/node", nodeSha256: files["toolchain/node"], nodeVersion: "v24.18.1",
    loader: "toolchain/node_modules/tsx/dist/loader.mjs", tsxVersion: "4.20.6", backend: "source/backend.ts" };
  const build = (dir: string) => {
    const inventorySha256 = put(join(dir, "build-inputs.json"), { ...identity, node: { path: dir, sha256: execution.nodeSha256 } });
    const record = { inventorySha256, files, execution, sourceHashes: sources, output: join(dir, "release"),
      releaseSchema: "pirate.complete-linux-web2-release/1", dockerExecuted: false, qualification: "UNRUN" };
    put(join(dir, "built-artifacts.json"), record);
    return record;
  };
  const a = build(primary), b = build(paired);
  const Entrypoint = [root + "/toolchain/node"], Cmd = [root + "/full-launch.mjs", plan + "/web2-launch.json"];
  const config = { User: "1000:1000", Entrypoint, Cmd };
  const image = join(base, "save");
  const payload = { architecture: "amd64", os: "linux", config };
  const id = sha(JSON.stringify(payload) + "\n");
  put(join(image, id + ".json"), payload);
  put(join(image, "manifest.json"), [{ Config: id + ".json", RepoTags: null, Layers: ["layer.tar"] }]);
  tar(primary, join(image, "layer.tar"), "release");
  tar(image, imageTar, "manifest.json", id + ".json", "layer.tar");
  const inspect = { Id: "sha256:" + id, Os: "linux", Architecture: "amd64", ...config };
  const recipe = { imageBase: PINNED_WEB2_IMAGE_BASE, uid: 1000, gid: 1000, installedReleasePath: root, planDirectory: plan };
  const manifest = {
    schema: "pirate.linux-web2-release-build-manifest/1", ...identity,
    artifactDigest: "0x" + mapHash(files), sourceDigest: "0x" + mapHash(sources), fileModesDigest: mapHash(modes),
    migrationPlanSha256: files["migration-plan.json"],
    lockfiles: { root: files["source/package-lock.json"], web: sha("web"), communityWizard: sha("wizard") },
    reproducibleBuild: {
      primaryOperationId: "one", pairedOperationId: "two", rawInventorySha256Identical: false,
      primaryRawInventorySha256: a.inventorySha256, pairedRawInventorySha256: b.inventorySha256,
      normalizedBuildInputsIdentical: true, normalizedBuildInputsDigest: sha("paired"),
      archiveBytesIdentical: true, primaryArchiveSha256: pin(primaryTar), pairedArchiveSha256: pin(pairedTar),
      fileCount: paths.length,
    },
    oci: { ...recipe, mode: "build-and-smoke", executed: true, caSmokePassed: true, imageId: inspect.Id,
      qualification: "OCI_BUILD_AND_CA_SMOKE_PASSED", dockerfileSha256: sha(renderWeb2ImageRecipe(recipe)) },
  };
  const cfg = { result, primary, paired, imageTar, imageSha256: pin(imageTar), output,
    sourceHead: identity.sourceHead, sourceTree: identity.sourceTree, manifestSha256: put(manifestPath, manifest),
    receiverSha256: pin(resolve("deploy/linux", receiver)) };
  const pack = (overrides = {}) => {
    const path = join(base, "pack.json");
    put(path, { ...cfg, ...overrides });
    return packWeb2ReleaseShipment(path);
  };
  await assert.rejects(pack({ manifestSha256: sha("wrong") }));
  await assert.rejects(pack({ paired: primary }));
  await assert.rejects(pack({ manifestSha256: put(manifestPath, { ...manifest, oci: { ...manifest.oci, executed: false } }) }));
  put(manifestPath, manifest);
  put(join(paired, "built-artifacts.json"), { ...b, sourceHashes: {} });
  await assert.rejects(pack());
  put(join(paired, "built-artifacts.json"), b);
  writeFileSync(pairedTar, "truncated");
  await assert.rejects(pack());
  copyFileSync(primaryTar, pairedTar);
  assert(!existsSync(output));
  const { shipmentSha256 } = await pack();
  await assert.rejects(pack());
  const index = join(output, "shipment.json");
  assert.equal(pin(index), shipmentSha256);
  const boot: Web2BootstrapRelease = JSON.parse(readFileSync(join(output, "bootstrap-body.json"), "utf8"));
  assert.deepEqual(boot, { schema: "pirate.linux-web2-bootstrap-release/1", root, sourceRoot: root + "/source",
    sourceHead: identity.sourceHead, sourceTree: identity.sourceTree, files, sourceHashes: sources, execution,
    imageId: inspect.Id, artifactDigest: manifest.artifactDigest, sourceDigest: manifest.sourceDigest });
  const installationId = "fixture-installation";
  const app = { key: "application", roles: ["application"], imageId: inspect.Id, argv: [...Entrypoint, ...Cmd], user: config.User,
    mounts: [{ source: plan, target: plan, readOnly: true }],
    ports: [{ ip: "127.0.0.1", host: 18443, container: 8443 }] };
  const policy = { schema: "pirate.web2-runtime-binding-policy/1", generation: 1, bindingDirectory: plan,
    bootstrapArtifactDigest: boot.artifactDigest, bootstrapSourceDigest: boot.sourceDigest,
    installationId, graph: { installationId, releaseRoot: root, stateRoots: { configuration: plan },
      schemaPath: root + "/workerd.capnp", migrationPlanFile: root + "/migration-plan.json", listenAddress: "0.0.0.0:8443" },
    target: { installationId, containers: [app] }, ingress: { upstream: "https://127.0.0.1:18443" } };
  const host = { schema: "pirate.linux-web2-host-provision/1", installationId, bootstrapBody: boot, bindingPolicyBody: policy,
    directories: { bindingDirectory: plan } };
  const provision = join(base, "provision.json"), projection = join(base, "inspect.json");
  put(provision, host);
  put(projection, inspect);
  function run(action: string, expected = 0, digest = shipmentSha256) {
    const args = [action, output, digest];
    if (action !== "verify") args.push(provision, pin(provision), projection, pin(projection));
    const result = spawnSync("/usr/bin/python3", ["-I", "-B", join(output, receiver), ...args],
      { cwd: base, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    assert.equal(result.status, expected, action + " " + result.stderr + result.stdout);
    if (expected) {
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^\{"error":"[a-z_]+"\}\n$/);
    } else return JSON.parse(result.stdout);
  }
  run("verify");
  run("verify", 1, sha("different cut"));
  const extra = join(output, "extra");
  put(extra, {});
  run("verify", 1);
  unlinkSync(extra);
  const archive = join(output, "release-primary.tar");
  const descriptor = JSON.parse(readFileSync(index, "utf8"));
  function repin(name: string) {
    const path = join(output, name);
    return put(index, { ...descriptor, files: { ...descriptor.files, [name]: { size: lstatSync(path).size, sha256: pin(path) } } });
  }
  writeFileSync(archive, "truncated");
  run("import", 1);
  copyFileSync(primaryTar, archive);
  const saved = join(output, "image.tar");
  put(join(image, id + ".json"), { ...payload, architecture: "arm64" });
  tar(image, saved, "manifest.json", id + ".json", "layer.tar");
  run("verify", 1, repin("image.tar"));
  copyFileSync(imageTar, saved);
  assert.equal(put(index, descriptor), shipmentSha256);
  for (const change of [{ Architecture: "arm64" }, { Cmd: Cmd.slice(1) }, { Id: "sha256:" + sha("other") }]) {
    put(projection, { ...inspect, ...change });
    run("import", 1);
  }
  put(projection, inspect);
  for (const change of [{ argv: Cmd }, { imageId: "tag" }, { user: "0:0" },
    { mounts: [] }, { mounts: [{ source: base, target: plan, readOnly: true }] },
    { mounts: [{ source: Cmd[1], target: Cmd[1], readOnly: true }] },
    { mounts: [{ source: plan, target: plan, readOnly: false }] },
    { mounts: [...app.mounts, { source: projection, target: plan + "/web2-original.json", readOnly: true }] },
    { mounts: [...app.mounts, { source: projection, target: Cmd[1], readOnly: true }] },
    { mounts: [...app.mounts, { source: base, target: root, readOnly: true }] },
    { ports: [{ ...app.ports[0], host: 8443 }] }, { ports: [{ ...app.ports[0], container: 18443 }] }]) {
    put(provision, { ...host, bindingPolicyBody: { ...policy, target: { installationId, containers: [{ ...app, ...change }] } } });
    run("import", 1);
  }
  put(provision, { ...host, bootstrapBody: { ...boot, root: plan } });
  run("import", 1);
  put(provision, host);
  const manifestCopy = join(output, "release-build-manifest.json");
  function refuseRepackedTree() {
    tar(primary, archive, "release");
    const pair = { ...manifest.reproducibleBuild, primaryArchiveSha256: pin(archive), pairedArchiveSha256: pin(archive) };
    put(manifestCopy, { ...manifest, reproducibleBuild: pair });
    const altered = structuredClone(descriptor);
    for (const path of ["release-build-manifest.json", "release-primary.tar"]) {
      const p = join(output, path);
      altered.files[path] = { size: lstatSync(p).size, sha256: pin(p) };
    }
    const alteredPin = put(index, altered);
    run("verify", 1, alteredPin);
    run("import", 1, alteredPin);
    assert(!existsSync(root));
  }
  // Empty directories do not change the file, authored source or mode maps.
  const ambient = join(stage, "node_modules");
  chmodSync(stage, 0o700);
  mkdirSync(ambient);
  chmodSync(ambient, 0o555);
  chmodSync(stage, 0o555);
  refuseRepackedTree();
  chmodSync(stage, 0o700);
  rmSync(ambient, { recursive: true });
  chmodSync(stage, 0o555);
  const backend = join(stage, "source/backend.ts");
  for (const mutate of [
    () => chmodSync(backend, 0o444),
    () => { chmodSync(backend, 0o600); writeFileSync(backend, "changed"); chmodSync(backend, 0o400); },
    () => { chmodSync(dirname(backend), 0o700); unlinkSync(backend); symlinkSync("../workerd", backend); chmodSync(dirname(backend), 0o555); },
  ]) {
    mutate();
    refuseRepackedTree();
  }
  copyFileSync(primaryTar, archive);
  copyFileSync(manifestPath, manifestCopy);
  put(index, descriptor);
  symlinkSync(plan, root);
  run("import", 1);
  assert(lstatSync(root).isSymbolicLink());
  unlinkSync(root);
  mkdirSync(join(base, ".git"));
  run("import", 1);
  rmSync(join(base, ".git"), { recursive: true });
  mkdirSync(root, { mode: 0o700 });
  run("import", 1);
  assert.deepEqual(readdirSync(root), []);
  rmSync(root, { recursive: true });
  const compete = () => new Promise<{ code: number; output: string }>((done, reject) => {
    execFile("/usr/bin/python3", ["-I", "-B", join(output, receiver), "import", output, shipmentSha256,
      provision, pin(provision), projection, pin(projection)], { cwd: base, env: { PATH: "/usr/bin:/bin" } },
    (err, stdout, stderr) => {
      if (err && (err.code !== 1 || !stderr.includes("shipment_refused"))) return reject(err);
      done({ code: err ? 1 : 0, output: stdout });
    });
  });
  const attempts = await Promise.all([compete(), compete()]);
  assert.deepEqual(attempts.map(x => x.code).sort(), [0, 1]);
  const receipt = JSON.parse(attempts.find(x => x.code === 0)!.output);
  assert.equal(receipt.shipmentSha256, shipmentSha256);
  assert.equal(receipt.imageId, inspect.Id);
  assert.equal(receipt.fileCount, paths.length);
  assert.equal(lstatSync(root).mode & 0o7777, 0o555);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = { keyId: "fixture", spki: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const signed = signRecord(boot, trust, privateKey.export({ format: "der", type: "pkcs8" }));
  assert.deepEqual(await verifyWeb2BootstrapRelease(signed, trust), boot);
  for (const path of paths) {
    assert.equal(pin(join(root, path)), files[path]);
    assert.equal(lstatSync(join(root, path)).mode & 0o7777, parseInt(modes[path], 8));
  }
  run("import", 1);
  assert.equal(run("check").action, "check");
  chmodSync(join(root, "source/backend.ts"), 0o444);
  run("check", 1);
  assert.equal(lstatSync(join(root, "source/backend.ts")).mode & 0o777, 0o444);
  t.diagnostic(JSON.stringify(receipt));
});
