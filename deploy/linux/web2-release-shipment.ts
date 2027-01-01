/** Offline lab packer. Inputs are the unchanged paired build and an independently
 * reviewed Docker save by ID. Never contact an engine or run the shipped code. */
import assert from "node:assert/strict";
import { assertVpsInput } from "../../harness/linux-full-target/vps-inputs.ts";
import { serviceInterfaceBytes, serviceInterfaceFile } from "./web2-service-interface.ts";
import { stageBeePayload, checkBeePayload, BEE_PAYLOAD } from "./web2-bee-payload.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hash, privateDirectory, privateFile, rawDigest, syncDirectory } from "./backend-state.ts";
import { canonicalDigest, readPrivateJSON, readPrivateText } from "./installed-records.ts";
import { installedExecutionPaths, type Web2BootstrapRelease } from "./installed-release.ts";
import { renderWeb2ImageRecipe, type Web2ReleaseBuildManifest } from "./web2-release-build.ts";

type Inputs = {
  beePayload?: string;
  result: string; primary: string; paired: string; output: string;
  sourceHead: string; sourceTree: string; manifestSha256: string;
  receiverSha256: string; imageTar: string; imageSha256: string;
};
type Maps = Pick<Web2BootstrapRelease, "execution" | "files" | "sourceHashes">;
type Built = Maps & { inventorySha256: string; output: string; releaseSchema: string;
  dockerExecuted: boolean; qualification: string };
const receiver = "web2-release-shipment-cli.py";
const limit = 16 * 1024 ** 2;
const exclusive = constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY;

async function maps(dir: string, digest: string, m: Web2ReleaseBuildManifest) {
  const raw = await readPrivateText(join(dir, "build-inputs.json"), limit);
  assert.equal(hash(raw), digest);
  const inventory = JSON.parse(raw);
  assert(inventory.profile === m.profile && inventory.sourceHead === m.sourceHead &&
    inventory.sourceTree === m.sourceTree);
  const built = await readPrivateJSON<Built>(join(dir, "built-artifacts.json"), limit);
  assert(built.inventorySha256 === digest && built.releaseSchema === "pirate.complete-linux-web2-release/1");
  // The inner builds have no OCI side effects. Only the paired manifest reports smoke.
  assert(built.dockerExecuted === false && built.qualification === "UNRUN");
  assert(isAbsolute(built.output) && basename(built.output) === "release");
  const { execution, files, sourceHashes } = built;
  assert.equal(execution.nodeSha256, inventory.node.sha256);
  return { maps: { execution, files, sourceHashes }, historicalOutput: built.output };
}

async function bootstrap(cfg: Inputs, m: Web2ReleaseBuildManifest): Promise<Web2BootstrapRelease> {
  assert(m.schema === "pirate.linux-web2-release-build-manifest/1" && m.profile === "web2-first-song/1");
  assert(m.sourceHead === cfg.sourceHead && m.sourceTree === cfg.sourceTree &&
    [cfg.sourceHead, cfg.sourceTree].every((s) => /^[0-9a-f]{40}$/.test(s)));
  const { oci, reproducibleBuild: pair } = m;
  assert(oci.mode === "build-and-smoke" && oci.executed === true && oci.caSmokePassed === true &&
    oci.qualification === "OCI_BUILD_AND_CA_SMOKE_PASSED" &&
    oci.imageId && /^sha256:[0-9a-f]{64}$/.test(oci.imageId));
  // The receiver hashes layers only when the tar has an index.json. Ship only the qualified bytes.
  if (Object.hasOwn(oci, "classicExport")) {
    const qualified: unknown = oci.classicExport?.imageSha256;
    assert(typeof qualified === "string" && rawDigest(qualified) && cfg.imageSha256 === qualified,
      "image_export_mismatch");
  }
  assert.equal(hash(renderWeb2ImageRecipe(oci)), oci.dockerfileSha256);
  assert(pair.normalizedBuildInputsIdentical === true && rawDigest(pair.normalizedBuildInputsDigest) &&
    pair.primaryOperationId !== pair.pairedOperationId && pair.archiveBytesIdentical === true &&
    pair.primaryArchiveSha256 === pair.pairedArchiveSha256 &&
    pair.rawInventorySha256Identical === (pair.primaryRawInventorySha256 === pair.pairedRawInventorySha256));
  const first = await maps(cfg.primary, pair.primaryRawInventorySha256, m);
  const second = await maps(cfg.paired, pair.pairedRawInventorySha256, m);
  assert.notEqual(first.historicalOutput, second.historicalOutput);
  assert.deepEqual(first.maps, second.maps);
  const { files, sourceHashes } = first.maps;
  assert.equal(Object.keys(files).length, pair.fileCount);
  assert.equal(files[serviceInterfaceFile], hash(serviceInterfaceBytes), "vps_service_interface_required");
  for (const path of Object.keys(files)) {
    if (path.startsWith("source/")) assertVpsInput(path.slice(7));
    assert(!/(^|\/)operator-tools([./]|$)/.test(path), "vps_operator_tools_refused");
  }
  assert.equal("0x" + canonicalDigest(files), m.artifactDigest);
  assert.equal("0x" + canonicalDigest(sourceHashes), m.sourceDigest);
  assert.equal(files["migration-plan.json"], m.migrationPlanSha256);
  assert.equal(files["source/package-lock.json"], m.lockfiles.root);
  assert(Object.hasOwn(files, "source/deploy/linux/web2-service-boot.ts"));
  const body: Web2BootstrapRelease = {
    schema: "pirate.linux-web2-bootstrap-release/1", sourceHead: m.sourceHead, sourceTree: m.sourceTree,
    root: oci.installedReleasePath, sourceRoot: join(oci.installedReleasePath, "source"),
    ...first.maps, artifactDigest: m.artifactDigest, sourceDigest: m.sourceDigest, imageId: oci.imageId,
  };
  installedExecutionPaths(body);
  return body;
}

// Hash the same stream that is written. Large tars never pass through JSON or memory buffers in full.
async function transfer(path: string, expected: string, destination?: string) {
  assert(rawDigest(expected));
  const source = await privateFile(path, 32 * 1024 ** 3);
  try {
    const dest = destination ? await open(destination, exclusive, 0o600) : undefined;
    try {
      const digest = createHash("sha256");
      let size = 0;
      const before = await source.stat({ bigint: true });
      for await (const chunk of source.createReadStream({ autoClose: false })) {
        size += chunk.length;
        assert(size <= before.size);
        digest.update(chunk);
        await dest?.writeFile(chunk);
      }
      const after = await source.stat({ bigint: true });
      assert(size > 0 && BigInt(size) === before.size && before.ctimeNs === after.ctimeNs);
      assert.equal(digest.digest("hex"), expected);
      await dest?.sync();
      return { size, sha256: expected };
    } finally { await dest?.close(); }
  } finally { await source.close(); }
}

async function write(dir: string, name: string, bytes: Buffer) {
  const dest = await open(join(dir, name), exclusive, 0o600);
  try {
    await dest.writeFile(bytes);
    await dest.sync();
  } finally { await dest.close(); }
  return { size: bytes.length, sha256: hash(bytes) };
}

export async function packWeb2ReleaseShipment(config: string) {
  await privateDirectory(dirname(config));
  const cfg = await readPrivateJSON<Inputs>(config);
  const dirs = [cfg.result, cfg.primary, cfg.paired];
  assert.equal(new Set(dirs).size, dirs.length);
  for (const dir of [...dirs, dirname(cfg.output), dirname(cfg.imageTar)]) await privateDirectory(dir);
  assert(join(dirname(cfg.output), basename(cfg.output)) === cfg.output &&
    ![".", "..", ""].includes(basename(cfg.output)));
  const script = fileURLToPath(new URL(receiver, import.meta.url));
  assert((await realpath(script)) === script && (await lstat(script)).isFile());
  const code = await readFile(script);
  assert.equal(hash(code), cfg.receiverSha256);
  const name = "release-build-manifest.json";
  const manifest = await readPrivateText(join(cfg.result, name));
  assert.equal(hash(manifest), cfg.manifestSha256);
  const m: Web2ReleaseBuildManifest = JSON.parse(manifest);
  const release = await bootstrap(cfg, m), shippedFiles = release.files;
  const body = Buffer.from(JSON.stringify(release) + "\n");
  assert(body.length < limit);
  await transfer(join(cfg.result, "release-paired.tar"), m.reproducibleBuild.pairedArchiveSha256);
  const archive = "release-primary.tar";
  await mkdir(cfg.output, { mode: 0o700 });
  await syncDirectory(dirname(cfg.output));
  const withBee = Object.hasOwn(cfg, "beePayload");
  const files: Record<string, { size: number; sha256: string }> = {
    [archive]: await transfer(join(cfg.result, archive), m.reproducibleBuild.primaryArchiveSha256, join(cfg.output, archive)),
    "image.tar": await transfer(cfg.imageTar, cfg.imageSha256, join(cfg.output, "image.tar")),
    [receiver]: await write(cfg.output, receiver, code),
    [name]: await write(cfg.output, name, Buffer.from(manifest)),
    "bootstrap-body.json": await write(cfg.output, "bootstrap-body.json", body),
  };
  await syncDirectory(cfg.output);
  if (withBee) {
    assert(typeof cfg.beePayload === "string" && isAbsolute(cfg.beePayload), "bee_source_required");
    const payload = await stageBeePayload(cfg.beePayload, cfg.output);
    files[BEE_PAYLOAD] = { size: await checkBeePayload(join(cfg.output, BEE_PAYLOAD)),
      sha256: payload.sha256 };
  }
  const index = { schema: withBee ? "pirate.web2-release-shipment/2" : "pirate.web2-release-shipment/1", files };
  const receipt = await write(cfg.output, "shipment.json", Buffer.from(JSON.stringify(index) + "\n"));
  await syncDirectory(cfg.output);
  // The host administrator pins this before the first root command.
  const setupSha256 = shippedFiles["source/deploy/linux/web2-host-setup-cli.py"];
  return { shipmentSha256: receipt.sha256, receiverSha256: cfg.receiverSha256, imageId: m.oci.imageId,
    ...(setupSha256 ? { setupSha256 } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    assert(process.argv.length === 4 && process.argv[2] === "--config");
    console.log(JSON.stringify(await packWeb2ReleaseShipment(process.argv[3])));
  } catch {
    console.error('{"error":"shipment_pack_refused"}');
    process.exitCode = 1;
  }
}
