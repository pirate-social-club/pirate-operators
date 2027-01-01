import { serviceFixture } from "./fixtures/web2-service-interface.ts";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { shipmentRoot } from "./fixtures/web2-shipment-root.ts";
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

test("paired shipment reaches the signed installed verifier without a checkout", async (t) => {
  const base = shipmentRoot();
  t.after(() => cleanup(base));
  assert.equal(lstatSync(base).mode & 0o777, 0o700);
  const root = join(base, "gen1"), plan = join(base, "configuration");
  const nativeRuntimeDirectory = "/run/fixture-runtime";
  const runtimeMount = { source: nativeRuntimeDirectory, target: nativeRuntimeDirectory, readOnly: false };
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
    "service-interface.json", "wizard/index.html", "source/package.json", "source/package-lock.json", "source/backend.ts",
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
    writeFileSync(p, path === "service-interface.json" ? serviceFixture :
      path === "source/package.json" ? '{"type":"module"}' :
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
  // Even agreeing build records cannot introduce hosted source or drop
  // the contract. Preserve the file count so these reach the VPS gate.
  for (const [path, reason] of [
    ["source/services/managed-publishing-worker.ts", /vps_input_refused/],
    ["operator-tools.tar.gz", /vps_operator_tools_refused/],
    ["unknown-interface.json", /vps_service_interface_required/],
  ] as const) {
    const changed = { ...files };
    delete changed[path === "unknown-interface.json" ? "service-interface.json" : "source/\uE000.ts"];
    changed[path] = sha("unexpected");
    put(join(primary, "built-artifacts.json"), { ...a, files: changed });
    put(join(paired, "built-artifacts.json"), { ...b, files: changed });
    await assert.rejects(pack(), reason);
  }
  put(join(primary, "built-artifacts.json"), a);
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
    mounts: [{ source: plan, target: plan, readOnly: true }, runtimeMount],
    ports: [{ ip: "127.0.0.1", host: 18443, container: 8443 }] };
  const policy = { schema: "pirate.web2-runtime-binding-policy/1", generation: 1, bindingDirectory: plan, nativeRuntimeDirectory,
    bootstrapArtifactDigest: boot.artifactDigest, bootstrapSourceDigest: boot.sourceDigest,
    installationId, graph: { installationId, releaseRoot: root, stateRoots: { configuration: plan },
      schemaPath: root + "/workerd.capnp", migrationPlanFile: root + "/migration-plan.json", listenAddress: "0.0.0.0:8443" },
    target: { installationId, allowedWritableRoots: [nativeRuntimeDirectory], containers: [app] }, ingress: { upstream: "https://127.0.0.1:18443" } };
  const host = { schema: "pirate.linux-web2-host-provision/1", installationId, bootstrapBody: boot, bindingPolicyBody: policy,
    directories: { bindingDirectory: plan, nativeRuntimeDirectory } };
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
      assert.match(result.stderr, /^\{"error":"shipment_refused"(?:,"code":"[a-z_]+")?\}\n$/);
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
  // A policy declaring a shipped client cannot ride an ordinary shipment.
  const beeName = "bee-2.8.5-linux-amd64";
  const beePin = "a2a5ab6245100e08fdfaa56d2f75a38b07cb286e5ff3d7fd5143775c48e3bedd";
  const withClient = (shipment: string, binary = beePin) => put(provision, {
    ...host, bindingPolicyBody: { ...policy, liveClient: {
      schema: "pirate.local-bee-client/1", mode: "light", version: "2.8.5",
      payment: "required", chainId: 100, binarySha256: binary, shipmentSha256: shipment,
    } },
  });
  withClient(shipmentSha256);
  run("import", 1);
  assert(!existsSync(root));
  put(provision, host);
  const badOutput = join(base, "bad-bee");
  await assert.rejects(pack({ output: badOutput, beePayload: projection }), /web2_bee_payload_digest/);
  assert(!existsSync(join(badOutput, "shipment.json")));
  const fake = join(output, beeName);
  put(fake, {});
  chmodSync(fake, 0o400);
  const forged = put(index, { schema: "pirate.web2-release-shipment/2",
    files: { ...descriptor.files, [beeName]: { size: lstatSync(fake).size, sha256: pin(fake) } } });
  run("verify", 1, forged);
  unlinkSync(fake);
  assert.equal(put(index, descriptor), shipmentSha256);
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
    { mounts: [] }, { mounts: [runtimeMount] },
    { mounts: [app.mounts[0]] },
    { mounts: [app.mounts[0], { ...runtimeMount, readOnly: true }] },
    { mounts: [app.mounts[0], { ...runtimeMount, source: base }] },
    { mounts: [...app.mounts, { ...runtimeMount, target: nativeRuntimeDirectory + "/shadow" }] },
    { mounts: [runtimeMount, { source: base, target: plan, readOnly: true }] },
    { mounts: [runtimeMount, { source: Cmd[1], target: Cmd[1], readOnly: true }] },
    { mounts: [runtimeMount, { source: plan, target: plan, readOnly: false }] },
    { mounts: [...app.mounts, { source: projection, target: plan + "/web2-original.json", readOnly: true }] },
    { mounts: [...app.mounts, { source: projection, target: Cmd[1], readOnly: true }] },
    { mounts: [...app.mounts, { source: base, target: root, readOnly: true }] },
    { ports: [{ ...app.ports[0], host: 8443 }] }, { ports: [{ ...app.ports[0], container: 18443 }] }]) {
    put(provision, { ...host, bindingPolicyBody: { ...policy, target: { ...policy.target, containers: [{ ...app, ...change }] } } });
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
  const compete = () => new Promise<{ code: number; output: string; errors: string }>((done, reject) => {
    execFile("/usr/bin/python3", ["-I", "-B", join(output, receiver), "import", output, shipmentSha256,
      provision, pin(provision), projection, pin(projection)], { cwd: base, env: { PATH: "/usr/bin:/bin" } },
    (err, stdout, stderr) => {
      if (err && (err.code !== 1 || !stderr.includes("shipment_refused"))) return reject(err);
      done({ code: err ? 1 : 0, output: stdout, errors: stderr });
    });
  });
  const attempts = await Promise.all([compete(), compete()]);
  assert.deepEqual(attempts.map(x => x.code).sort(), [0, 1]);
  const winner = attempts.find(x => x.code === 0)!;
  const receipt = JSON.parse(winner.output);
  assert.deepEqual(winner.errors.trim().split("\n").map(line => JSON.parse(line).part),
    ["hash_files", "hash_layers", "read_archive", "write_tree", "check_stage", "sync_stage", "check_tree"]);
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

  // Opt in only with the reviewed public distribution in an isolated lab.
  const source = process.env.PIRATE_TEST_BEE_BINARY;
  if (!source) {
    t.diagnostic("Bee positive shipment UNRUN. Supply PIRATE_TEST_BEE_BINARY for the pinned artifact.");
    return;
  }
  cleanup(root);
  cleanup(output);
  const shipped = await pack({ beePayload: source });
  const cut = shipped.shipmentSha256;
  assert.equal(run("verify", 0, cut).beeBinarySha256, beePin);
  run("import", 1, cut);
  withClient(shipmentSha256);
  run("import", 1, cut);
  withClient(cut, sha("other"));
  run("import", 1, cut);
  assert(!existsSync(root));
  withClient(cut);
  const location = join(base, "bee-shipment-" + cut);
  symlinkSync(plan, location);
  run("import", 1, cut);
  assert(lstatSync(location).isSymbolicLink());
  unlinkSync(location);
  const imported = run("import", 0, cut);
  assert.equal(imported.beeBinarySha256, beePin);
  assert.equal(imported.shipmentSha256, cut);
  const binary = join(location, beeName);
  assert.equal(lstatSync(binary).mode & 0o7777, 0o400);
  assert.equal(pin(binary), beePin);
  assert.equal(pin(join(location, "shipment.json")), cut);
  assert.equal(run("check", 0, cut).beeBinarySha256, beePin);
  const { verifyBeeShipment } = await import("../deploy/linux/web2-bee-shipment.ts");
  await verifyBeeShipment(boot, cut);
  await assert.rejects(verifyBeeShipment({ ...boot, imageId: "sha256:" + sha("other") }, cut));
  chmodSync(binary, 0o500);
  run("check", 1, cut);
  await assert.rejects(verifyBeeShipment(boot, cut));
  chmodSync(binary, 0o600);
  writeFileSync(binary, "changed");
  chmodSync(binary, 0o400);
  run("check", 1, cut);
  await assert.rejects(verifyBeeShipment(boot, cut));
  unlinkSync(binary);
  run("check", 1, cut);
  assert(!existsSync(binary));
  t.diagnostic(JSON.stringify({ beeShipmentVerified: cut, binarySha256: beePin }));
});

test("OCI-hybrid shipment enforces authoritative classic overlay2 vs Docker 29 containerd store semantics", async (t) => {
  const {
    CONTAINERD_SNAPSHOTTER_DRIVER_TYPE,
    OCI_CONFIG_MEDIA_TYPE,
    OCI_INDEX_MEDIA_TYPE,
    OCI_LAYER_TAR_MEDIA_TYPE,
    OCI_MANIFEST_MEDIA_TYPE,
    deriveDockerOciImageBindingFromTarFile,
    readDockerOciImageBinding,
    runDockerImageIdentityCli,
    writeDockerOciImageBinding,
  } = await import("../deploy/linux/docker-image-identity.ts");
  let baseParent = tmpdir();
  if (baseParent.includes(".") && process.env.TEST_SHARD &&
      process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/pirate-root-tests.")) {
    baseParent = dirname(baseParent);
  }
  const base = process.getuid!() === 0 ? shipmentRoot() : mkdtempSync(join(baseParent, "s-"));
  t.after(() => cleanup(base));
  const root = join(base, "gen1"), plan = join(base, "configuration");
  const nativeRuntimeDirectory = "/run/fixture-runtime";
  const runtimeMount = { source: nativeRuntimeDirectory, target: nativeRuntimeDirectory, readOnly: false };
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
    "service-interface.json", "wizard/index.html", "source/package.json", "source/package-lock.json", "source/backend.ts",
    "source/services/community-application.ts", "source/services/linux-community.ts",
    "source/packages/community/web2-native-business-binding.ts",
    ...["local-install-main", "local-installation", "web2-local-installation", "web2-launch",
      "web2-service", "web2-service-boot", "web2-runtime-binding", "web2-host-provision-cli"]
      .map((name) => "source/deploy/linux/" + name + ".ts"),
  ];
  const dirs = new Set<string>();
  for (const path of paths) {
    const p = join(stage, path);
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
    for (let d = dirname(p); d !== primary; d = dirname(d)) dirs.add(d);
    writeFileSync(p, path === "service-interface.json" ? serviceFixture :
      path === "source/package.json" ? '{"type":"module"}' :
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

  const identity = { sourceHead: "3".repeat(40), sourceTree: "4".repeat(40), profile: "web2-first-song/1" };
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
  const launchConfig = { User: "1000:1000", Entrypoint, Cmd };
  const ociDir = join(base, "oci-save");
  const blobsDir = join(ociDir, "blobs", "sha256");
  mkdirSync(blobsDir, { recursive: true, mode: 0o700 });
  const diffIds: string[] = [];
  const layerPaths: string[] = [];
  const layerDescriptors: Array<{ mediaType: string; digest: string; size: number }> = [];
  for (let i = 0; i < 3; i++) {
    const lsrc = join(base, `lsrc-${i}`);
    mkdirSync(lsrc, { recursive: true, mode: 0o700 });
    writeFileSync(join(lsrc, `layer-${i}.txt`), `oci-layer-${i}\n`, { mode: 0o600 });
    const ltar = join(base, `l-${i}.tar`);
    tar(lsrc, ltar, `layer-${i}.txt`);
    const bytes = readFileSync(ltar);
    const hex = sha(bytes);
    const digest = "sha256:" + hex;
    writeFileSync(join(blobsDir, hex), bytes, { mode: 0o600 });
    diffIds.push(digest);
    layerPaths.push(`blobs/sha256/${hex}`);
    layerDescriptors.push({ mediaType: OCI_LAYER_TAR_MEDIA_TYPE, digest, size: bytes.byteLength });
  }
  const configPayload = {
    architecture: "amd64",
    os: "linux",
    config: launchConfig,
    rootfs: { type: "layers", diff_ids: diffIds },
  };
  const configBytes = Buffer.from(JSON.stringify(configPayload), "utf8");
  const configHex = sha(configBytes);
  const configId = "sha256:" + configHex;
  writeFileSync(join(blobsDir, configHex), configBytes, { mode: 0o600 });

  const ociManifestPayload = {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST_MEDIA_TYPE,
    config: { mediaType: OCI_CONFIG_MEDIA_TYPE, digest: configId, size: configBytes.byteLength },
    layers: layerDescriptors,
  };
  const manifestBytes = Buffer.from(JSON.stringify(ociManifestPayload), "utf8");
  const manifestHex = sha(manifestBytes);
  const manifestId = "sha256:" + manifestHex;
  writeFileSync(join(blobsDir, manifestHex), manifestBytes, { mode: 0o600 });

  writeFileSync(join(ociDir, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }), { mode: 0o600 });
  writeFileSync(
    join(ociDir, "index.json"),
    JSON.stringify({
      schemaVersion: 2,
      mediaType: OCI_INDEX_MEDIA_TYPE,
      manifests: [{ mediaType: OCI_MANIFEST_MEDIA_TYPE, digest: manifestId, size: manifestBytes.byteLength }],
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(ociDir, "manifest.json"),
    JSON.stringify([{ Config: `blobs/sha256/${configHex}`, RepoTags: null, Layers: layerPaths }]),
    { mode: 0o600 },
  );
  tar(ociDir, imageTar, "oci-layout", "index.json", "manifest.json", "blobs");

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
    oci: { ...recipe, mode: "build-and-smoke", executed: true, caSmokePassed: true, imageId: configId,
      qualification: "OCI_BUILD_AND_CA_SMOKE_PASSED", dockerfileSha256: sha(renderWeb2ImageRecipe(recipe)) },
  };
  const packCfgPath = join(base, "pack-oci.json");
  put(packCfgPath, {
    result, primary, paired, imageTar, imageSha256: pin(imageTar), output,
    sourceHead: identity.sourceHead, sourceTree: identity.sourceTree,
    manifestSha256: put(manifestPath, manifest), receiverSha256: pin(resolve("deploy/linux", receiver)),
  });
  const { shipmentSha256 } = await packWeb2ReleaseShipment(packCfgPath);

  // TypeScript tar derivation matches packed image.tar canonically
  const tsBinding = await deriveDockerOciImageBindingFromTarFile(join(output, "image.tar"), configId);
  assert.equal(tsBinding.configDigest, configId);
  assert.equal(tsBinding.manifestDigest, manifestId);
  assert.equal(tsBinding.manifestSize, manifestBytes.byteLength);
  assert.deepEqual(tsBinding.rootFsLayers, diffIds);

  const boot: Web2BootstrapRelease = JSON.parse(readFileSync(join(output, "bootstrap-body.json"), "utf8"));
  assert.equal(boot.imageId, configId);
  const resourceDir = join(base, "resources");
  mkdirSync(resourceDir, { mode: 0o700 });
  const installationId = "fixture-oci-installation";
  const app = {
    key: "application", roles: ["application"], imageId: configId, argv: [...Entrypoint, ...Cmd], user: launchConfig.User,
    mounts: [{ source: plan, target: plan, readOnly: true }, runtimeMount],
    ports: [{ ip: "127.0.0.1", host: 18443, container: 8443 }],
  };
  const policy = {
    schema: "pirate.web2-runtime-binding-policy/1", generation: 1, bindingDirectory: plan, nativeRuntimeDirectory,
    bootstrapArtifactDigest: boot.artifactDigest, bootstrapSourceDigest: boot.sourceDigest,
    installationId, graph: { installationId, releaseRoot: root, stateRoots: { configuration: plan },
      schemaPath: root + "/workerd.capnp", migrationPlanFile: root + "/migration-plan.json", listenAddress: "0.0.0.0:8443" },
    target: { installationId, allowedWritableRoots: [nativeRuntimeDirectory], resourceDirectory: resourceDir, containers: [app] }, ingress: { upstream: "https://127.0.0.1:18443" },
  };
  const host = { schema: "pirate.linux-web2-host-provision/1", installationId, bootstrapBody: boot, bindingPolicyBody: policy,
    directories: { bindingDirectory: plan, nativeRuntimeDirectory } };
  const provision = join(base, "provision-oci.json"), projection = join(base, "inspect-oci.json");
  put(provision, host);

  const validContainerdInspect = {
    Id: manifestId,
    Os: "linux",
    Architecture: "amd64",
    ...launchConfig,
    Driver: "overlayfs",
    DriverStatus: [["driver-type", CONTAINERD_SNAPSHOTTER_DRIVER_TYPE]],
    Descriptor: { mediaType: OCI_MANIFEST_MEDIA_TYPE, digest: manifestId, size: manifestBytes.byteLength },
    RootFS: { Type: "layers", Layers: diffIds },
  };
  const validClassicInspect = {
    Id: configId,
    Os: "linux",
    Architecture: "amd64",
    ...launchConfig,
    Driver: "overlay2",
    DriverStatus: [["Backing Filesystem", "extfs"]],
    RootFS: { Type: "layers", Layers: diffIds },
  };

  function runCli(action: string, expected = 0, digest = shipmentSha256) {
    const args = [action, output, digest];
    if (action !== "verify") args.push(provision, pin(provision), projection, pin(projection));
    const res = spawnSync("/usr/bin/python3", ["-I", "-B", join(output, receiver), ...args],
      { cwd: base, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    assert.equal(res.status, expected, action + " " + res.stderr + res.stdout);
    if (expected) {
      assert.equal(res.stdout, "");
      assert.match(res.stderr, /^\{"error":"shipment_refused"(?:,"code":"[a-z_]+")?\}\n$/);
      return null;
    }
    return JSON.parse(res.stdout);
  }

  const verifyReceipt = runCli("verify");
  assert.equal(verifyReceipt.imageId, configId);
  assert.equal(verifyReceipt.derivedManifest, manifestId);
  assert.equal(verifyReceipt.derivedManifestSize, manifestBytes.byteLength);

  // 1-byte corrupted layer payload (same exact size!) in image.tar must be refused on verify and import
  const shipIndexPath = join(output, "shipment.json");
  const origShipDesc = JSON.parse(readFileSync(shipIndexPath, "utf8"));
  const firstLayerHex = diffIds[0]!.slice(7);
  const firstLayerBlobPath = join(blobsDir, firstLayerHex);
  const origLayerBlob = readFileSync(firstLayerBlobPath);
  const flippedLayerBlob = Buffer.from(origLayerBlob);
  flippedLayerBlob[0] = (flippedLayerBlob[0]! ^ 0xff) & 0xff;
  writeFileSync(firstLayerBlobPath, flippedLayerBlob, { mode: 0o600 });
  const savedImagePath = join(output, "image.tar");
  tar(ociDir, savedImagePath, "oci-layout", "index.json", "manifest.json", "blobs");
  const corruptShipPin = put(shipIndexPath, {
    ...origShipDesc,
    files: { ...origShipDesc.files, "image.tar": { size: lstatSync(savedImagePath).size, sha256: pin(savedImagePath) } },
  });
  put(projection, validContainerdInspect);
  runCli("verify", 1, corruptShipPin);
  runCli("import", 1, corruptShipPin);
  writeFileSync(firstLayerBlobPath, origLayerBlob, { mode: 0o600 });
  copyFileSync(imageTar, savedImagePath);
  assert.equal(put(shipIndexPath, origShipDesc), shipmentSha256);

  // Fail-closed refusals across classic, ambiguous, and containerd inspect projections
  for (const badInspect of [
    // Classic daemon returning manifest ID or OCI Descriptor or wrong layers
    { ...validClassicInspect, Id: manifestId },
    { ...validClassicInspect, Descriptor: validContainerdInspect.Descriptor },
    { ...validClassicInspect, RootFS: { Type: "layers", Layers: [...diffIds].reverse() } },
    // Ambiguous store modes
    { ...validContainerdInspect, DriverStatus: [] },
    { ...validContainerdInspect, Driver: "overlay2" },
    { ...validContainerdInspect, DriverStatus: [["driver-type", "io.containerd.snapshotter.v2"]] },
    // Containerd daemon with unmapped ID, raw config ID, wrong Descriptor size/type/mediaType, wrong layers, wrong launch fields
    { ...validContainerdInspect, Id: "sha256:" + sha("unmapped") },
    { ...validContainerdInspect, Id: configId },
    { ...validContainerdInspect, Descriptor: { ...validContainerdInspect.Descriptor, size: manifestBytes.byteLength + 1 } },
    { ...validContainerdInspect, Descriptor: { ...validContainerdInspect.Descriptor, size: true } },
    { ...validContainerdInspect, Descriptor: { ...validContainerdInspect.Descriptor, mediaType: "application/vnd.docker.distribution.manifest.v2+json" } },
    { ...validContainerdInspect, RootFS: { Type: "layers", Layers: [...diffIds].reverse() } },
    { ...validContainerdInspect, RootFS: { Type: "layers", Layers: diffIds.slice(0, 2) } },
    { ...validContainerdInspect, Architecture: "arm64" },
    { ...validContainerdInspect, User: "0:0" },
  ]) {
    put(projection, badInspect);
    runCli("import", 1);
  }

  // Provision config MUST preserve canonical configId and supply resourceDirectory for containerd
  put(projection, validContainerdInspect);
  put(provision, { ...host, bindingPolicyBody: { ...policy, target: { ...policy.target, containers: [{ ...app, imageId: manifestId }] } } });
  runCli("import", 1);
  put(provision, { ...host, bindingPolicyBody: { ...policy, target: { installationId, allowedWritableRoots: [nativeRuntimeDirectory], containers: [app] } } });
  runCli("import", 1);
  put(provision, host);

  // Valid Docker 29 containerd import persists verified binding in resourceDirectory + verifies readback
  const importReceipt = runCli("import");
  assert.equal(importReceipt.imageId, configId);
  assert.equal(importReceipt.derivedManifest, manifestId);
  assert.equal(importReceipt.derivedManifestSize, manifestBytes.byteLength);
  assert.equal(importReceipt.storeMode, "containerd-snapshotter");
  const expectedBindingFile = join(resourceDir, `oci-image-binding-${configHex}.json`);
  assert.equal(importReceipt.ociBindingFile, expectedBindingFile);
  assert.equal(importReceipt.ociBindingSha256, pin(expectedBindingFile));
  assert.equal(lstatSync(expectedBindingFile).mode & 0o777, 0o600);
  // Persisted Python-produced binding passes TypeScript controller readback verifier verbatim
  const controllerReadback = await readDockerOciImageBinding(resourceDir, configId);
  assert.deepEqual(controllerReadback, tsBinding);

  const checkContainerd = runCli("check");
  assert.equal(checkContainerd.imageId, configId);
  assert.equal(checkContainerd.storeMode, "containerd-snapshotter");
  assert.equal(checkContainerd.ociBindingFile, expectedBindingFile);
  assert.equal(checkContainerd.ociBindingSha256, importReceipt.ociBindingSha256);

  // Tampered, byte-only drifted (reordered keys / whitespace-only), or missing persisted binding fails closed on TS and Python check
  const origBindingRaw = readFileSync(expectedBindingFile);
  writeFileSync(expectedBindingFile, JSON.stringify({ ...tsBinding, manifestSize: tsBinding.manifestSize + 1 }) + "\n", { mode: 0o600 });
  runCli("check", 1);
  const reorderedBindingJson = JSON.stringify(Object.fromEntries(Object.entries(tsBinding).reverse())) + "\n";
  const prettyBindingJson = JSON.stringify(tsBinding, null, 2) + "\n";
  for (const byteDrift of [reorderedBindingJson, prettyBindingJson]) {
    writeFileSync(expectedBindingFile, byteDrift, { mode: 0o600 });
    runCli("check", 1);
    await assert.rejects(readDockerOciImageBinding(resourceDir, configId), /oci_binding_canonical_mismatch/);
    await assert.rejects(writeDockerOciImageBinding(resourceDir, tsBinding), /oci_image_binding_conflict/);
  }
  unlinkSync(expectedBindingFile);
  runCli("check", 1);
  writeFileSync(expectedBindingFile, origBindingRaw, { mode: 0o600 });
  assert.equal(runCli("check").ociBindingSha256, importReceipt.ociBindingSha256);

  // Direct U3 TS producer (runDockerImageIdentityCli bind-tar / writeDockerOciImageBinding) -> U5 Python import + check idempotent reuse,
  // plus byte-only drift refusal BEFORE root promotion on Python import and TS reuse/read.
  cleanup(root);
  unlinkSync(expectedBindingFile);
  const cliProduced = await runDockerImageIdentityCli([
    "--action", "bind-tar",
    "--tar", savedImagePath,
    "--config-digest", configId,
    "--resource-dir", resourceDir,
    "--tar-sha256", pin(savedImagePath),
  ]);
  assert.equal(cliProduced.status, "created");
  assert.equal(cliProduced.bindingFile, expectedBindingFile);
  assert.equal(cliProduced.bindingSha256, importReceipt.ociBindingSha256);
  assert.equal((await writeDockerOciImageBinding(resourceDir, tsBinding)).status, "reused");
  for (const byteDrift of [reorderedBindingJson, prettyBindingJson]) {
    writeFileSync(expectedBindingFile, byteDrift, { mode: 0o600 });
    await assert.rejects(readDockerOciImageBinding(resourceDir, configId), /oci_binding_canonical_mismatch/);
    await assert.rejects(writeDockerOciImageBinding(resourceDir, tsBinding), /oci_image_binding_conflict/);
    runCli("import", 1);
    assert.equal(existsSync(root), false);
  }
  unlinkSync(expectedBindingFile);
  const cliReproduced = await runDockerImageIdentityCli([
    "--action", "bind-tar",
    "--tar", savedImagePath,
    "--config-digest", configId,
    "--resource-dir", resourceDir,
    "--tar-sha256", pin(savedImagePath),
  ]);
  assert.equal(cliReproduced.status, "created");
  assert.equal(cliReproduced.bindingSha256, importReceipt.ociBindingSha256);
  const reusedImport = runCli("import");
  assert.equal(reusedImport.imageId, configId);
  assert.equal(reusedImport.storeMode, "containerd-snapshotter");
  assert.equal(reusedImport.ociBindingFile, expectedBindingFile);
  assert.equal(reusedImport.ociBindingSha256, cliReproduced.bindingSha256);
  const reusedCheck = runCli("check");
  assert.equal(reusedCheck.ociBindingFile, expectedBindingFile);
  assert.equal(reusedCheck.ociBindingSha256, cliReproduced.bindingSha256);

  // Classic overlay2 check on the same canonical release succeeds when classic daemon reports configId
  put(projection, validClassicInspect);
  const checkClassic = runCli("check");
  assert.equal(checkClassic.imageId, configId);
  assert.equal(checkClassic.storeMode, "classic");
});
