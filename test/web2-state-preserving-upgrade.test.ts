// Offline populated-state qualification for same-installation Linux Web2 upgrades:
// preserves immutable original, registration, publishing authority, account/session,
// profile, catalog post and media across interrupted upgrade, retry, rollback, and restart.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer as createNetServer } from "node:net";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { hostname, tmpdir } from "node:os";
import { createWalletClient, encodeFunctionData, http, keccak256, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { acquireOperation, hash, processIdentity } from "../deploy/linux/backend-state.ts";
import { renderFullNativeConfig, type NativeGraph } from "../deploy/linux/full-native-config.ts";
import {
  canonicalDigest,
  evidenceId,
  readPrivateJSON,
  signRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { FullRelease, Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import type { InstalledContainer, InstalledTarget } from "../deploy/linux/local-target-controller.ts";
import maintenanceBootstrap from "../deploy/linux/maintenance.bootstrap.mjs";
import type { PublicIngress } from "../deploy/linux/public-ingress.ts";
import type { Web2SchemaPlan } from "../deploy/linux/web2-initialization.ts";
import { upgradeWeb2Schema } from "../deploy/linux/web2-initialization.ts";
import {
  authenticateWeb2Enrollment,
  type Web2ChainAuthority,
  type Web2HostAdmission,
  type Web2InstallPlan,
} from "../deploy/linux/web2-profile-authority.ts";
import {
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import {
  executeWeb2StatePreservingUpgrade,
  rollbackStoppedWeb2Upgrade,
  type Web2StatePreservingUpgradeInputs,
  type Web2UpgradeJournal,
} from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { enrollmentDocument } from "../packages/community/hosted-enrollment.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import {
  ownerGrantDigest,
  validateOwnerGrant,
} from "../packages/release/owner-grant.ts";
import { nativeCanonical, nativeDigest } from "../packages/community/native-business-binding.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import { ABSENT_REGISTRATION, validatePost } from "../packages/community/post-manifest.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import { web2ProfileDocument, parseWeb2ProfileDocument } from "../packages/community/web2-directory.ts";
import {
  installationPlanCommitmentTypedData,
  unsignedInstallationPlanCommitment,
  type Web2InstallationPlanCommitment,
} from "../packages/community/web2-installation-commitment.ts";
import {
  web2ApplicationReleaseBody,
  web2NativeUpgrade,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../packages/community/web2-native-business-binding.ts";
import { web2PublishingActivationBodyFor } from "../packages/community/web2-publishing-activation.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../packages/community-setup/linux-web2-profile.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import linuxApplication from "../services/linux-community.ts";
import { Miniflare } from "miniflare";
import { communityMigrations } from "../harness/package-migrations.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";

const execFileAsync = promisify(execFile);

const QUALIFIED_MIRROR_CID =
  "bafybeihedtk2wlpexcezdcovuycdlachulx2wujedtwmchi3jinirp4wme";
const GEN1_SOURCE_HEAD = "b427d02b4971551ca26bdee7b763e1c35834084e";
const GEN2_SOURCE_HEAD = "95645cc478663d13a7cbda64ad3851746e5ab325";

const OVERLAY_PATHS = [
  "packages/community/catalog-phase-rebuild.sql",
  "packages/community/catalog-obligation.sql",
  "packages/community/native-business.sql",
];

async function loadMigrationAndSchemaPlan(releaseSha256: string) {
  const migrationDir = join(process.cwd(), "apps/community-wizard/infra/migrations");
  const allFiles = (await readdir(migrationDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  const files = communityMigrations(allFiles, {
    rewards: true,
    ownerPublishing: true,
    v4: true,
    rewardClosure: true,
    media: true,
    dance: true,
  });
  const [{ stdout: migOut }, { stdout: overlayOut }] = await Promise.all([
    execFileAsync(
      "/usr/bin/python3",
      ["-B", "deploy/linux/split-migrations.py", migrationDir, JSON.stringify(files)],
      { maxBuffer: 4 * 1024 * 1024 },
    ),
    execFileAsync(
      "/usr/bin/python3",
      [
        "-B",
        "deploy/linux/split-migrations.py",
        process.cwd(),
        JSON.stringify(OVERLAY_PATHS),
        "web2-first-song/1",
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    ),
  ]);
  const migrations = JSON.parse(migOut) as Array<{
    name: string;
    sha256: string;
    sql: string;
    statements: string[];
  }>;
  const web2Schema: Web2SchemaPlan = {
    schema: "pirate.linux-web2-schema/1",
    overlays: JSON.parse(overlayOut),
  };
  return {
    schema: "pirate.linux-migration-plan/1" as const,
    qualificationOnly: true as const,
    releaseSha256,
    migrations,
    web2Schema,
  };
}

async function hasAmbientCheckoutOrModules(dir: string) {
  for (let cur = dir; ; cur = dirname(cur)) {
    for (const name of [".git", "node_modules"]) {
      try {
        await lstat(join(cur, name));
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    if (dirname(cur) === cur) return false;
  }
}

async function releaseSafeTempRoot() {
  for (const candidate of [
    process.env.TMPDIR ?? "",
    "/media/t42/codedrive/tmp",
    "/tmp",
    tmpdir(),
  ].filter(Boolean)) {
    try {
      const resolved = await realpath(candidate);
      if (!(await hasAmbientCheckoutOrModules(resolved))) return resolved;
    } catch {
      /* Try next candidate. */
    }
  }
  return realpath("/tmp");
}

async function restoreWritable(dir: string) {
  try {
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) await restoreWritable(target);
      else await chmod(target, 0o600).catch(() => {});
    }
  } catch {
    /* Ignore best-effort cleanup errors. */
  }
}

async function createImmutableReleaseTree(
  releaseRoot: string,
  sourceHead: string,
  sourceTree: string,
  imageId: string,
  migrationPlan: Record<string, unknown>,
  marker: string,
  trust: TrustAnchor,
  privateKey: Uint8Array,
): Promise<SignedRecord<Web2BootstrapRelease>> {
  const files = new Map<string, Uint8Array>();
  const put = (path: string, content: string) =>
    files.set(path, new TextEncoder().encode(content));
  put("toolchain/node", `node-fixture-${marker}\n`);
  put("toolchain/node_modules/tsx/dist/loader.mjs", "export {}\n");
  put(
    "toolchain/node_modules/tsx/package.json",
    JSON.stringify({ name: "tsx", version: "4.20.6" }),
  );
  put("source/package.json", JSON.stringify({ type: "module" }));
  for (const path of [
    "source/backend.ts",
    "source/deploy/linux/local-install-main.ts",
    "source/deploy/linux/local-installation.ts",
    "source/deploy/linux/web2-local-installation.ts",
    "source/deploy/linux/web2-launch.ts",
    "source/deploy/linux/web2-service.ts",
    "source/deploy/linux/web2-runtime-binding.ts",
    "source/packages/community/web2-native-business-binding.ts",
    "source/services/community-application.ts",
    "source/services/linux-community.ts",
  ]) {
    put(path, `// fixture ${marker} ${path}\n`);
  }
  put("wizard/index.html", `<!doctype html><!-- ${marker} -->\n`);
  for (const path of [
    "application.mjs",
    "queue.mjs",
    "maintenance.mjs",
    "database.worker.js",
    "bucket.worker.js",
    "object-entry.worker.js",
    "shared.worker.js",
    "zod.worker.js",
    "assets.worker.mjs",
    "asset-index.json",
    "egress-policy.worker.mjs",
    "deny.worker.mjs",
    "full-gateway.worker.mjs",
    "full-startup.worker.mjs",
    "selected-handler-observer.worker.mjs",
    "maintenance.bootstrap.mjs",
    "cold-reconcile.worker.mjs",
    "workerd",
    "workerd.capnp",
    "full-launch.mjs",
  ]) {
    put(path, `// fixture module ${marker} ${path}\n`);
  }
  put("migration-plan.json", JSON.stringify(migrationPlan) + "\n");

  for (const [path, bytes] of files) {
    const dest = join(releaseRoot, path);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await writeFile(dest, bytes, { mode: 0o600 });
  }
  const inventory: Record<string, string> = {};
  const sourceHashes: Record<string, string> = {};
  for (const [path, bytes] of files) {
    const digest = createHash("sha256").update(bytes).digest("hex");
    inventory[path] = digest;
    if (path.startsWith("source/") && !path.split("/").includes("node_modules"))
      sourceHashes[path.slice(7)] = digest;
  }
  async function freeze(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = join(directory, entry.name);
      if (entry.isDirectory()) await freeze(target);
    }
    await chmod(directory, 0o555);
  }
  for (const path of files.keys()) await chmod(join(releaseRoot, path), 0o444);
  await freeze(releaseRoot);

  const bootstrapBody: Web2BootstrapRelease = {
    schema: "pirate.linux-web2-bootstrap-release/1",
    sourceHead,
    sourceTree,
    root: releaseRoot,
    sourceRoot: join(releaseRoot, "source"),
    execution: {
      node: "toolchain/node",
      nodeSha256: inventory["toolchain/node"]!,
      nodeVersion: "v24.18.1",
      loader: "toolchain/node_modules/tsx/dist/loader.mjs",
      tsxVersion: "4.20.6",
      backend: "source/backend.ts",
    },
    files: Object.fromEntries(
      [...files.keys()].sort().map((k) => [k, inventory[k]!]),
    ),
    sourceHashes,
    artifactDigest: "0x" + canonicalDigest(inventory),
    sourceDigest: "0x" + canonicalDigest(sourceHashes),
    imageId,
  };
  return signRecord(bootstrapBody, trust, privateKey);
}

interface StubContainerRecord {
  Id: string;
  Name: string;
  Image: string;
  Config: {
    Image: string;
    Entrypoint: string[];
    Cmd: string[];
    User: string;
    Hostname: string;
    Labels: Record<string, string>;
  };
  HostConfig: {
    Privileged: boolean;
    ReadonlyRootfs: boolean;
    PidMode: string;
    RestartPolicy: { Name: string };
    CapDrop: string[];
  };
  Mounts: Array<{ Source: string; Destination: string; RW: boolean }>;
  State: {
    Status: string;
    Running: boolean;
    Paused: boolean;
    Restarting: boolean;
    Dead: boolean;
    Pid: number;
    ExitCode: number;
    StartedAt: string;
  };
}

interface UpgradeDockerState {
  daemonId: string;
  networkId: string;
  containers: StubContainerRecord[];
  counts: { create: number; start: number; stop: number; rm: number };
  injectLostReply?: "stop" | "rm" | "create" | null;
}

async function createUpgradeDockerStub(
  root: string,
  initial: UpgradeDockerState,
) {
  const statePath = join(root, "docker-upgrade-state.json");
  await writeFile(statePath, JSON.stringify(initial, null, 2) + "\n", { mode: 0o600 });
  const scriptPath = join(root, "fake-docker-upgrade");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const statePath = ${JSON.stringify(statePath)};
const read = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const write = (s) => fs.writeFileSync(statePath, JSON.stringify(s, null, 2) + "\\n");
let args = process.argv.slice(2);
while (args.length && (args[0] === "--host" || args[0] === "--config")) args = args.slice(2);
const state = read();
if (args[0] === "info") {
  process.stdout.write(JSON.stringify({
    ID: state.daemonId,
    Name: os.hostname(),
    OSType: "linux",
    Architecture: "x86_64",
    ServerVersion: "27.0.0-fixture",
    KernelVersion: "6.8.0-fixture",
    Driver: "overlay2",
    CgroupVersion: "2",
  }) + "\\n");
  process.exit(0);
}
if (args[0] === "network" && args[1] === "inspect") {
  const id = args[2];
  if (id !== state.networkId) process.exit(1);
  process.stdout.write(JSON.stringify([{ Id: state.networkId, Driver: "bridge", Scope: "local" }]) + "\\n");
  process.exit(0);
}
if (args[0] === "container" && args[1] === "ls") {
  let rows = state.containers;
  for (let i = 2; i < args.length; i++) {
    if (args[i] === "--filter" && args[i + 1]?.startsWith("label=")) {
      const [k, v] = args[i + 1].slice(6).split("=");
      rows = rows.filter((c) => c.Config.Labels[k] === v);
      i++;
    }
  }
  process.stdout.write(rows.map((c) => c.Id).join("\\n") + (rows.length ? "\\n" : ""));
  process.exit(0);
}
if (args[0] === "inspect") {
  const fmtIdx = args.indexOf("--format");
  const ids = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--type" || args[i] === "--format") { i++; continue; }
    ids.push(args[i]);
  }
  const rows = ids.map((id) => state.containers.find((c) => c.Id === id)).filter(Boolean);
  if (fmtIdx >= 0) {
    for (const row of rows) process.stdout.write(JSON.stringify(row) + "\\n");
  } else {
    process.stdout.write(JSON.stringify(rows) + "\\n");
  }
  process.exit(0);
}
if (args[0] === "container" && args[1] === "create") {
  let name = "", hostname = "", user = "", entrypoint = "";
  const labels = {}, mounts = [];
  let i = 2;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "--pull=never" || a === "--read-only" || a === "--cap-drop=ALL" || a === "--security-opt=no-new-privileges" || a === "--restart=no") continue;
    if (a === "--name") { name = args[++i]; continue; }
    if (a === "--hostname") { hostname = args[++i]; continue; }
    if (a === "--user") { user = args[++i]; continue; }
    if (a === "--network" || a === "--publish") { i++; continue; }
    if (a === "--label") { const kv = args[++i]; const eq = kv.indexOf("="); labels[kv.slice(0, eq)] = kv.slice(eq + 1); continue; }
    if (a === "--mount") {
      const parts = Object.fromEntries(args[++i].split(",").map((p) => p.includes("=") ? p.split("=") : [p, "true"]));
      mounts.push({ Source: parts.src, Destination: parts.dst, RW: parts.readonly !== "true" });
      continue;
    }
    if (a === "--entrypoint") { entrypoint = args[++i]; continue; }
    break;
  }
  const image = args[i++];
  const cmd = args.slice(i);
  if (state.containers.some((c) => c.Name === "/" + name)) {
    process.stderr.write("conflict: container name already exists\\n");
    process.exit(1);
  }
  const id = crypto.createHash("sha256").update(name + ":" + image + ":" + (state.counts.create + 1)).digest("hex");
  state.counts.create++;
  state.containers.push({
    Id: id,
    Name: "/" + name,
    Image: image,
    Config: { Image: image, Entrypoint: [entrypoint], Cmd: cmd, User: user, Hostname: hostname, Labels: labels },
    HostConfig: { Privileged: false, ReadonlyRootfs: true, PidMode: "", RestartPolicy: { Name: "no" }, CapDrop: ["ALL"] },
    Mounts: mounts,
    State: { Status: "created", Running: false, Paused: false, Restarting: false, Dead: false, Pid: 0, ExitCode: 0, StartedAt: "" },
  });
  const lost = state.injectLostReply === "create";
  if (lost) state.injectLostReply = null;
  write(state);
  if (lost) { process.stderr.write("simulated lost create reply\\n"); process.exit(1); }
  process.stdout.write(id + "\\n");
  process.exit(0);
}
if (args[0] === "container" && args[1] === "stop") {
  const id = args[args.length - 1];
  const row = state.containers.find((c) => c.Id === id);
  if (!row) process.exit(1);
  if (row.State.Pid > 0) {
    try { process.kill(row.State.Pid, "SIGKILL"); } catch {}
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      try { process.kill(row.State.Pid, 0); } catch { break; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  state.counts.stop++;
  row.State.Status = "exited";
  row.State.Running = false;
  row.State.Pid = 0;
  row.State.ExitCode = 0;
  const lost = state.injectLostReply === "stop";
  if (lost) state.injectLostReply = null;
  write(state);
  if (lost) { process.stderr.write("simulated lost stop reply\\n"); process.exit(1); }
  process.stdout.write(id + "\\n");
  process.exit(0);
}
if (args[0] === "container" && args[1] === "rm") {
  const id = args[args.length - 1];
  const idx = state.containers.findIndex((c) => c.Id === id);
  if (idx < 0) process.exit(1);
  state.counts.rm++;
  state.containers.splice(idx, 1);
  const lost = state.injectLostReply === "rm";
  if (lost) state.injectLostReply = null;
  write(state);
  if (lost) { process.stderr.write("simulated lost rm reply\\n"); process.exit(1); }
  process.stdout.write(id + "\\n");
  process.exit(0);
}
if (args[0] === "container" && args[1] === "start") {
  const id = args[args.length - 1];
  const row = state.containers.find((c) => c.Id === id);
  if (!row) process.exit(1);
  state.counts.start++;
  row.State.Status = "running";
  row.State.Running = true;
  row.State.Pid = process.pid;
  row.State.ExitCode = 0;
  row.State.StartedAt = new Date(Date.now() + state.counts.start * 1000).toISOString();
  write(state);
  process.stdout.write(id + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected docker args: " + JSON.stringify(args) + "\\n");
process.exit(1);
`;
  await writeFile(scriptPath, script, { mode: 0o700 });
  const dockerSha256 = hash(await readFile(scriptPath));
  return {
    docker: scriptPath,
    dockerSha256,
    readState: async () =>
      JSON.parse(await readFile(statePath, "utf8")) as UpgradeDockerState,
    writeState: async (next: UpgradeDockerState) =>
      writeFile(statePath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 }),
  };
}

function makeContainerSpec(
  installationId: string,
  releaseRoot: string,
  imageId: string,
  planDir: string,
  networkId: string,
  stateRoots: Record<string, string>,
  runtimeDir: string,
  containerName: string,
): InstalledContainer {
  const argv = [
    join(releaseRoot, "toolchain/node"),
    join(releaseRoot, "full-launch.mjs"),
    join(planDir, "web2-launch.json"),
  ];
  const config = {
    Image: imageId,
    Entrypoint: [argv[0]!],
    Cmd: argv.slice(1),
    User: "1000:1000",
    Hostname: containerName,
    Labels: {
      "io.pirate.installation": installationId,
      "io.pirate.resource": "application",
    },
  };
  return {
    key: "application",
    name: containerName,
    imageId,
    configurationDigest: canonicalDigest(config),
    ingress: false,
    user: "1000:1000",
    argv,
    roles: ["application"],
    network: networkId,
    ports: [{ ip: "127.0.0.1", host: 18443, container: 8443 }],
    mounts: [
      { source: stateRoots.database!, target: "/var/lib/pirate/database", readOnly: false },
      { source: stateRoots.objects!, target: "/var/lib/pirate/objects", readOnly: false },
      { source: stateRoots.jobs!, target: "/var/lib/pirate/jobs", readOnly: false },
      { source: stateRoots.scheduler!, target: "/var/lib/pirate/scheduler", readOnly: false },
      { source: stateRoots.readiness!, target: "/var/lib/pirate/readiness", readOnly: false },
      { source: runtimeDir, target: "/run/pirate-native", readOnly: false },
      { source: planDir, target: "/etc/pirate/configuration", readOnly: true },
    ],
  };
}

async function createPopulatedGen1Fixture(t: TestContext) {
  const baseTmp = await releaseSafeTempRoot();
  const root = await mkdtemp(join(baseTmp, "web2-upgrade-fixture-"));
  t.after(async () => {
    await restoreWritable(root);
    await rm(root, { recursive: true, force: true });
  });

  const dirs = [
    "control",
    "docker-config",
    "resources",
    "output",
    "maintenance",
    "plan",
    "runtime",
    "state/database",
    "state/objects",
    "state/jobs",
    "state/scheduler",
    "state/readiness",
    "secrets",
    "ingress-data",
    "ingress-config",
  ];
  for (const dir of dirs)
    await mkdir(join(root, dir), { recursive: true, mode: 0o700 });

  const planDir = join(root, "plan");
  const runtimeDir = join(root, "runtime");
  const stateRoots = {
    configuration: planDir,
    database: join(root, "state/database"),
    objects: join(root, "state/objects"),
    jobs: join(root, "state/jobs"),
    scheduler: join(root, "state/scheduler"),
    readiness: join(root, "state/readiness"),
  };
  await writeFile(join(root, "secrets/tls.key"), "fixture-tls-key\n", { mode: 0o600 });
  await writeFile(join(root, "secrets/tls.crt"), "fixture-tls-crt\n", { mode: 0o600 });
  await writeFile(join(root, "secrets/readback.key"), "a".repeat(64) + "\n", { mode: 0o600 });
  await writeFile(join(planDir, "probe-plan.json"), "{}\n", { mode: 0o600 });

  // Local EVM + Directory V3 + Posts + IPFS fixture.
  const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
  t.after(() => hosted.close());
  hosted.state.clock = Math.floor(Date.now() / 1000);
  const origin = "https://upgrade-community.example";
  const recognitionSigner = privateKeyToAccount(`0x${"55".repeat(32)}`);
  const recognitionPublicProfile = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("upgrade-fixture-recognition-namespace") as Hex,
    origin: "https://recognition.upgrade.example",
    signer: recognitionSigner.address.toLowerCase() as Address,
    providerBindingSha256: hashText("upgrade-fixture-provider-binding") as Hex,
  };
  const recognitionProfile = {
    ...recognitionPublicProfile,
    sha256: hashJson(recognitionPublicProfile) as Hex,
  };
  const publisherAccount = hosted.accounts.publisher;
  const publisherWallet = createWalletClient({
    account: publisherAccount,
    chain: { ...foundry, id: 6343 },
    transport: http(hosted.proxyUrl, { retryCount: 0 }),
  });

  const input = await hosted.permissionless();
  input.config.app.origin = origin;
  input.config.feed.endpoint = origin + "/api/feed";
  input.config.policies.admission = {
    version: CATALOG_OWNER_POLICY_VERSION,
    sha256: CATALOG_OWNER_POLICY_HASH,
  };
  input.config.policies.recognition = recognitionProfile;
  const configurationBytes = new TextEncoder().encode(canonical(input.config));
  const configurationPin = await preparePin(configurationBytes, "application/json");
  hosted.pins.set(configurationPin.uri, configurationBytes);
  input.body.config = input.config;
  input.body.uri = configurationPin.uri;
  const prepared = await hosted.prepare(input);

  // Redeem and mine the community registration on-chain.
  const redeemed = await hosted.post("/redeem", prepared.registrationAuth);
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed));
  await hosted.mine();
  const redeemedStatus = redeemed.body as {
    operations: Array<{ kind: string; transactionHash?: Hex }>;
  };
  const registrationTxHash = redeemedStatus.operations.find(
    (op) => op.kind === "registration",
  )?.transactionHash;
  assert(registrationTxHash, JSON.stringify(redeemed.body));
  const regReceipt = await hosted.client.getTransactionReceipt({ hash: registrationTxHash });

  const deployment = {
    schema: "pirate.community-deployment/2" as const,
    origin,
    name: input.config.app.label,
    planId: hashText("web2-upgrade-plan").slice(2),
    postingPeriod: "web2-upgrade-period",
    rpcUrl: hosted.proxyUrl,
    ipfsGateways: [hosted.proxyUrl],
    managedOrigin: "https://managed.example",
    directoryProfile: web2ProfileDocument(input.profile),
    posts: hosted.posts,
    freshness: { maxSafeBlockAgeSeconds: "600" },
  };
  const draft: LinuxWeb2Draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: deployment.name,
    origin: deployment.origin,
    deployment,
    configuration: input.config,
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: prepared.e.id,
      communityId: input.config.communityId,
      installationId: input.config.installationId,
      profile: deployment.directoryProfile,
      configurationUri: input.body.uri,
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: registrationTxHash,
          receipt: {
            transactionHash: regReceipt.transactionHash,
            blockNumber: String(regReceipt.blockNumber),
            blockHash: regReceipt.blockHash,
            status: regReceipt.status,
          },
        },
      ],
    },
    authorization: {
      enrollment: enrollmentDocument(prepared.e),
      controllerSignature: prepared.auth.controllerSignature,
    },
  });

  const {
    communityId: _c,
    communityKey: _k,
    installationId: _i,
    ...directoryDeployment
  } = draft.enrollment.profile;
  const chain: Web2ChainAuthority = {
    client: hosted.client,
    send: communityIpfsTransport(deployment),
    now: () => BigInt(hosted.state.clock),
    maxSafeBlockAgeSeconds: 600n,
    deployment: directoryDeployment,
    registrar: hosted.policy.registrar,
    registrarRevision: BigInt(hosted.policy.registrarRevision),
  };

  // Signer trust anchor.
  const keys = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId: "web2-upgrade-issuer",
    spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const privateKey = keys.privateKey.export({ format: "der", type: "pkcs8" });

  // Create immutable gen-1 and gen-2 release trees with real migration + Web2 schema plans.
  const gen1ReleaseSha = hash("release-b427d02-gen1");
  const gen2ReleaseSha = hash("release-95645cc-gen2");
  const gen1MigrationPlan = await loadMigrationAndSchemaPlan(gen1ReleaseSha);
  const gen2MigrationPlan = await loadMigrationAndSchemaPlan(gen2ReleaseSha);
  const gen1ReleaseRoot = join(root, "release-gen1");
  const gen2ReleaseRoot = join(root, "release-gen2");
  const gen1ImageId = "sha256:" + hash("image-gen1-b427d02");
  const gen2ImageId = "sha256:" + hash("image-gen2-95645cc");
  const gen1Bootstrap = await createImmutableReleaseTree(
    gen1ReleaseRoot,
    GEN1_SOURCE_HEAD,
    "1".repeat(40),
    gen1ImageId,
    gen1MigrationPlan,
    "gen1",
    trust,
    privateKey,
  );
  const gen2Bootstrap = await createImmutableReleaseTree(
    gen2ReleaseRoot,
    GEN2_SOURCE_HEAD,
    "2".repeat(40),
    gen2ImageId,
    gen2MigrationPlan,
    "gen2",
    trust,
    privateKey,
  );

  // Docker socket + stateful local controller stub.
  const socket = join(root, "docker.sock");
  const sockServer = createNetServer();
  sockServer.listen(socket);
  await once(sockServer, "listening");
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        sockServer.close((e) => (e ? reject(e) : resolve())),
      ),
  );
  const installationId = "pirate-upgrade-web2-6343-01";
  const durableScope = hash("upgrade-durable-scope");
  const daemonId = "daemon-upgrade-fixture-1";
  const networkId = hash("upgrade-bridge-network");
  const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
  const hostFingerprint = canonicalDigest({
    machineId,
    daemonId,
    installationId,
    stateRoot: root,
  });

  const gen1Spec = makeContainerSpec(
    installationId,
    gen1ReleaseRoot,
    gen1ImageId,
    planDir,
    networkId,
    stateRoots,
    runtimeDir,
    "pirate-web2-app-gen1",
  );
  const gen2Spec = makeContainerSpec(
    installationId,
    gen2ReleaseRoot,
    gen2ImageId,
    planDir,
    networkId,
    stateRoots,
    runtimeDir,
    "pirate-web2-app-gen2",
  );
  // Spawn a real disposable OS process to back the running gen-1 container so
  // local-target-controller.stop() verifies genuine OS lifetime termination!
  const gen1Process = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
    stdio: "ignore",
  });
  await once(gen1Process, "spawn");
  assert(gen1Process.pid);
  t.after(() => {
    try { gen1Process.kill("SIGKILL"); } catch {}
  });

  const gen1ContainerId = hash("gen1-running-container-id");
  const docker = await createUpgradeDockerStub(root, {
    daemonId,
    networkId,
    counts: { create: 0, start: 0, stop: 0, rm: 0 },
    containers: [
      {
        Id: gen1ContainerId,
        Name: "/" + gen1Spec.name,
        Image: gen1Spec.imageId,
        Config: {
          Image: gen1Spec.imageId,
          Entrypoint: [gen1Spec.argv[0]!],
          Cmd: gen1Spec.argv.slice(1),
          User: gen1Spec.user,
          Hostname: gen1Spec.name,
          Labels: {
            "io.pirate.installation": installationId,
            "io.pirate.resource": gen1Spec.key,
          },
        },
        HostConfig: {
          Privileged: false,
          ReadonlyRootfs: true,
          PidMode: "",
          RestartPolicy: { Name: "no" },
          CapDrop: ["ALL"],
        },
        Mounts: gen1Spec.mounts.map((m) => ({
          Source: m.source,
          Destination: m.target,
          RW: !m.readOnly,
        })),
        State: {
          Status: "running",
          Running: true,
          Paused: false,
          Restarting: false,
          Dead: false,
          Pid: gen1Process.pid,
          ExitCode: 0,
          StartedAt: "2026-12-06T12:00:00.000Z",
        },
      },
    ],
  });
  await writeFile(
    join(root, "resources", evidenceId(gen1Spec.key) + ".json"),
    JSON.stringify({ id: gen1ContainerId, key: gen1Spec.key }) + "\n",
    { mode: 0o600 },
  );

  const caPath = join(root, "secrets/tls.crt");
  const caddyStubPath = join(root, "secrets/caddy-stub");
  await writeFile(caddyStubPath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin,
    upstream: "https://127.0.0.1:18443",
    upstreamServerName: "127.0.0.1",
    upstreamCaFile: caPath,
    upstreamCaSha256: hash(await readFile(caPath)),
    executable: caddyStubPath,
    executableSha256: hash(await readFile(caddyStubPath)),
    configurationFile: join(root, "ingress-config/Caddyfile"),
    dataDirectory: join(root, "ingress-data"),
    httpPort: 18080,
    httpsPort: 18444,
    tls: { kind: "local-fixture-ca" },
  };

  const makeTarget = (spec: InstalledContainer): InstalledTarget => ({
    installationId,
    daemonId,
    docker: docker.docker,
    dockerSha256: docker.dockerSha256,
    socket,
    dockerConfig: join(root, "docker-config"),
    stateRoot: root,
    maintenanceDirectory: join(root, "maintenance"),
    resourceDirectory: join(root, "resources"),
    outputDirectory: join(root, "output"),
    cwd: root,
    environment: { HOME: process.env.HOME },
    hostWriters: [],
    allowedReadOnlyRoots: [planDir],
    allowedWritableRoots: [join(root, "state"), runtimeDir],
    containers: [spec],
  });

  const gen1Target = makeTarget(gen1Spec);
  const gen2Target = makeTarget(gen2Spec);
  const currentAdmissionFile = join(root, "web2-host-admission.json");
  const activationFile = join(root, "web2-publishing-activation.json");
  const nowMs = Date.now();

  const makeGraph = (
    releaseRoot: string,
    extraBindings: NativeGraph["applicationBindings"],
  ): Omit<NativeGraph, "directoryRuntimeBinding"> => ({
    installationId,
    durableScope,
    releaseRoot,
    schemaPath: join(releaseRoot, "workerd.capnp"),
    stateRoots,
    socket: join(runtimeDir, "control.sock"),
    applicationBindings: extraBindings,
    actors: [],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    queueConfiguration: { scope: durableScope },
    maintenanceConfiguration: { scope: durableScope },
    allowedOrigins: [origin, hosted.proxyUrl],
    secretBindings: [],
    listenAddress: "127.0.0.1:18443",
    tls: {
      keyFile: join(root, "secrets/tls.key"),
      certificateFile: join(root, "secrets/tls.crt"),
    },
    migrationPlanFile: join(releaseRoot, "migration-plan.json"),
    probePlanFile: join(planDir, "probe-plan.json"),
    readbackKeyFile: join(root, "secrets/readback.key"),
  });

  const gen1PolicyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: gen1Bootstrap.body.artifactDigest,
    bootstrapSourceDigest: gen1Bootstrap.body.sourceDigest,
    installationId,
    generation: 1,
    issuedAt: nowMs - 120_000,
    expiresAt: nowMs + 3_600_000,
    origin,
    hostFingerprint,
    graph: makeGraph(gen1ReleaseRoot, []),
    target: gen1Target,
    ingress,
    currentAdmissionFile,
    bindingDirectory: planDir,
    nativeRuntimeDirectory: runtimeDir,
  };
  const gen2PolicyBody: Web2RuntimeBindingPolicy = {
    ...gen1PolicyBody,
    bootstrapArtifactDigest: gen2Bootstrap.body.artifactDigest,
    bootstrapSourceDigest: gen2Bootstrap.body.sourceDigest,
    generation: 2,
    graph: makeGraph(gen2ReleaseRoot, [
      { name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([QUALIFIED_MIRROR_CID]) },
    ]),
    target: gen2Target,
  };
  const gen1Policy = signRecord(gen1PolicyBody, trust, privateKey);
  const gen2Policy = signRecord(gen2PolicyBody, trust, privateKey);

  // Build and persist gen-1 installation records (web2-original.json, web2-host-admission.json, web2-launch.json, web2-publishing-activation.json).
  const gen1TargetDigest = web2TargetDigest(gen1Target, ingress, runtimeDir);
  const gen2TargetDigest = web2TargetDigest(gen2Target, ingress, runtimeDir);
  const gen1Evidence = await authenticateWeb2Enrollment(chain, draft);
  const gen1FullRelease: FullRelease = {
    ...gen1Bootstrap.body,
    schema: "pirate.complete-linux-web2-release/1",
    graph: {
      ...gen1PolicyBody.graph,
      directoryRuntimeBinding: JSON.stringify(deployment),
      applicationBindings: [
        { name: "COMMUNITY_NAME", text: draft.name },
        { name: "PLAN_ID", text: draft.deployment.planId },
        { name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: activationFile },
      ],
    },
    requiredRoles: gen1PolicyBody.graph.requiredRoles,
  };
  const signedGen1Release = signRecord(gen1FullRelease, trust, privateKey);
  const signedGen1AppRelease = signRecord(
    web2ApplicationReleaseBody(gen1FullRelease),
    trust,
    privateKey,
  );
  const gen1PlanBody: Web2InstallPlan = {
    schema: "pirate.linux-web2-install-plan/1",
    planId: "web2-" + draft.enrollment.enrollmentId.slice(2),
    installationId,
    durableScope,
    generation: 1,
    draft,
    releaseArtifactDigest: gen1Bootstrap.body.artifactDigest,
    releaseSourceDigest: gen1Bootstrap.body.sourceDigest,
    targetDigest: gen1TargetDigest,
    hostFingerprint,
    enrollment: gen1Evidence,
    registrationAuthority: {
      registrar: hosted.policy.registrar,
      registrarRevision: String(hosted.policy.registrarRevision),
      maxSafeBlockAgeSeconds: deployment.freshness.maxSafeBlockAgeSeconds,
    },
  };
  const signedGen1Plan = signRecord(gen1PlanBody, trust, privateKey);
  const gen1AdmissionBody: Web2HostAdmission = {
    schema: "pirate.linux-web2-host-admission/1",
    installationId,
    directoryInstallationId: draft.enrollment.installationId,
    communityId: draft.enrollment.communityId,
    generation: 1,
    issuedAt: nowMs - 60_000,
    expiresAt: nowMs + 3_600_000,
    hostFingerprint,
    releaseArtifactDigest: gen1Bootstrap.body.artifactDigest,
    targetDigest: gen1TargetDigest,
    draftDigest: canonicalDigest(draft),
    revokedPlanIds: [],
  };
  const signedGen1Admission = signRecord(gen1AdmissionBody, trust, privateKey);
  await writeFile(join(planDir, "web2-original.json"), JSON.stringify(signedGen1Plan) + "\n", {
    mode: 0o600,
  });
  await writeFile(currentAdmissionFile, JSON.stringify(signedGen1Admission) + "\n", {
    mode: 0o600,
  });
  await writeFile(
    join(planDir, "web2-launch.json"),
    JSON.stringify({
      schema: "pirate.linux-web2-launch/1",
      release: signedGen1Release,
      applicationRelease: signedGen1AppRelease,
      trust,
      currentAdmissionFile,
      minimumGeneration: 1,
      privateRuntimeDirectory: runtimeDir,
      maintenanceDirectory: join(root, "maintenance"),
    }) + "\n",
    { mode: 0o600 },
  );

  // Create real signed web2-publishing-activation.json bound to gen-1 original plan.
  const ownerWallet = hosted.accounts.controller.address.toLowerCase() as Address;
  const wallSec = Math.floor(Date.now() / 1000);
  const grantDraft = {
    schema: "pirate.owner-publishing-grant/1" as const,
    sha256: ("0x" + "00".repeat(32)) as `0x${string}`,
    communityId: input.config.communityId,
    communityOrigin: origin,
    ownerWallet,
    policy: input.config.policies.admission,
    destination: {
      chainId: input.config.chainId,
      postsContract: input.config.postsContract,
      publisher: input.config.publisher,
    },
    validFrom: wallSec - 60,
    expiresAt: wallSec + 3600,
    limits: {
      songs: 3,
      pinAdds: 15,
      pinBytes: String(64 * 1024 * 1024),
      recognitionRequests: 12,
      postFeeWei: "90000000000000",
    },
  };
  const ownerGrant = validateOwnerGrant({
    ...grantDraft,
    sha256: ownerGrantDigest(grantDraft),
  });
  const selBody = {
    schema: "pirate.web2-configured-owner-grant/1" as const,
    scope: {
      schema: "pirate.web2-owner-grant-scope/1" as const,
      enrollmentId: draft.enrollment.enrollmentId,
      installationId: input.config.installationId,
      hostInstallationId: installationId,
      deploymentDigest: hashJson(deployment) as `0x${string}`,
      communityId: input.config.communityId,
      origin,
      controller: input.config.controller,
      ownerWallet,
      policy: input.config.policies.admission,
      chainId: 6343 as const,
      postsContract: input.config.postsContract,
      publisher: input.config.publisher,
    },
    grant: ownerGrant,
    admissionReference: "upgrade-fixture-admission",
  };
  const authBody = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId: input.config.communityId,
    ownerWallet,
    policy: input.config.policies.admission,
    validFrom: ownerGrant.validFrom,
    expiresAt: ownerGrant.expiresAt,
  };
  const attBody = {
    schema: "pirate.web2-publishing-attachment/1" as const,
    selection: { ...selBody, selectionDigest: hashJson(selBody) as `0x${string}` },
    authorization: {
      authorization: authBody,
      signature: await hosted.accounts.controller.signTypedData(
        ownerAuthorizationTypedData(authBody, input.config),
      ),
    },
    custodyBindingDigest: hashText("upgrade-fixture-custody") as `0x${string}`,
  };
  const activationBody = web2PublishingActivationBodyFor({
    plan: gen1PlanBody,
    attachment: { ...attBody, digest: hashJson(attBody) as `0x${string}` },
    managedProfileHash: hashText("upgrade-fixture-managed-profile") as `0x${string}`,
    managedProfileGeneration: 1,
  });
  const signedActivation = signRecord(activationBody, trust, privateKey);
  const activationJson = canonical(signedActivation) + "\n";
  await writeFile(activationFile, activationJson, { mode: 0o600 });

  // Initialize REAL empty SQLite D1 + R2 runtime using maintenance.bootstrap.mjs for gen 1!
  const mf = new Miniflare({
    modules: true,
    script: "export default {fetch(){return new Response('fixture')}}",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
    r2Buckets: ["MEDIA"],
  });
  t.after(() => mf.dispose());
  const runtime = {
    db: await mf.getD1Database("DB"),
    media: (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket,
    dispose: () => mf.dispose(),
  };
  const originalObj: Web2NativeOriginal = {
    schema: "pirate.web2-native-application-original/1",
    record: signedGen1Plan,
    release: signedGen1AppRelease,
    trust,
    durableScope,
  };
  const originalJson = nativeCanonical(originalObj);
  const gen1InitRes = await maintenanceBootstrap.fetch(
    new Request("http://localhost/initialize", { method: "POST" }),
    {
      DB: runtime.db,
      MEDIA: runtime.media,
      MIGRATION_PLAN_JSON: JSON.stringify(gen1MigrationPlan),
      NATIVE_APPLICATION_ORIGINAL_JSON: originalJson,
    },
  );
  assert.equal(gen1InitRes.status, 200, await gen1InitRes.clone().text());

  // Populate gen-1 application state via the real linuxApplication.fetch entrypoint!
  const pinServiceStub = {
    fetch: async () => Response.json({ ok: true }),
  };
  const managedReleaseStub = {
    fetch: async () =>
      Response.json({
        profileHash: activationBody.managedProfileHash,
        ownerRelease: {
          configured: true,
          grantSha256: ownerGrant.sha256,
          selectionDigest: attBody.selection.selectionDigest,
          admissionReference: selBody.admissionReference,
        },
      }),
  };
  const makeAppEnv = (extra: Record<string, unknown> = {}) => ({
    DB: runtime.db,
    MEDIA: runtime.media,
    JOBS: { send: async () => {} },
    ASSETS: { fetch: async () => new Response("fixture assets") },
    COMMUNITY_NAME: draft.name,
    PLAN_ID: deployment.planId,
    APPLICATION_PROFILE_HASH: hashText("upgrade-app-profile"),
    COMMUNITY_PUBLISHER_PRIVATE_KEY: "0x" + "5".padStart(64, "0"),
    MANAGED_PROFILE_HASH: activationBody.managedProfileHash!,
    RECOGNITION_PROFILE_JSON: JSON.stringify(recognitionProfile),
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
    NATIVE_APPLICATION_ORIGINAL_JSON: originalJson,
    WEB2_PUBLISHING_ACTIVATION_JSON: activationJson,
    COMMUNITY_PIN_SERVICE: pinServiceStub,
    MANAGED_RELEASE_SERVICE: managedReleaseStub,
    ...extra,
  });

  const gen1Env = makeAppEnv();
  const ownerAccount = hosted.accounts.controller;
  const postGen1 = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    linuxApplication.fetch(
      new Request(origin + path, {
        method: "POST",
        headers: { origin, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
      gen1Env as never,
    );

  // 1) Real MOSS login -> creates community_accounts, credential_bindings, community_sessions, native_business_bindings.
  const chRes = await postGen1("/api/auth/challenge", { address: ownerAccount.address });
  assert.equal(chRes.status, 200, await chRes.clone().text());
  const ch = (await chRes.json()) as { id: string; message: string };
  const verifyRes = await postGen1("/api/auth/verify", {
    id: ch.id,
    signature: await ownerAccount.signMessage({ message: ch.message }),
  });
  assert.equal(verifyRes.status, 200, await verifyRes.clone().text());
  const sessionCookie = verifyRes.headers.get("set-cookie")!.split(";")[0]!;
  const verifyBody = (await verifyRes.json()) as {
    authenticated: boolean;
    csrf: string;
  };
  assert.equal(verifyBody.authenticated, true);
  const authHeaders = {
    cookie: sessionCookie,
    "x-csrf-token": verifyBody.csrf,
  };
  const preSessionRes = await linuxApplication.fetch(
    new Request(origin + "/api/session", { headers: { cookie: sessionCookie } }),
    gen1Env as never,
  );
  assert.equal(preSessionRes.status, 200, await preSessionRes.clone().text());
  const sessionView = (await preSessionRes.json()) as {
    authenticated: boolean;
    authorId: Hex;
    mossAddress: string;
    csrf: string;
  };
  assert.equal(sessionView.authenticated, true);
  assert(typeof sessionView.authorId === "string" && sessionView.authorId.startsWith("0x"));
  const preOwnerRes = await linuxApplication.fetch(
    new Request(origin + "/api/profile/owner", { headers: { cookie: sessionCookie } }),
    gen1Env as never,
  );
  assert.equal(preOwnerRes.status, 200, await preOwnerRes.clone().text());
  const preOwner = (await preOwnerRes.json()) as { accountId: string };
  const sessionBody = {
    accountId: preOwner.accountId,
    authorId: sessionView.authorId,
    mossAddress: sessionView.mossAddress,
    csrf: sessionView.csrf,
  };
  assert(typeof sessionBody.accountId === "string" && sessionBody.accountId.length > 0);

  // 2) Save a real owner profile (community_profiles).
  const profilePut = await linuxApplication.fetch(
    new Request(origin + "/api/profile/owner", {
      method: "PUT",
      headers: { origin, "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({
        mutationId: "33333333-3333-4333-8333-333333333333",
        expectedRevision: 0,
        displayName: "Community Founder",
        bio: "Original catalog song recorded before generation upgrade.",
        avatarRef: null,
        coverRef: null,
      }),
    }),
    gen1Env as never,
  );
  assert.equal(profilePut.status, 200, await profilePut.clone().text());

  // 3) Publish a real pirate.community-post/4 song on-chain + pin MP3 audio/lyrics/manifest + populate D1 catalog obligations!
  const audioBytes = new Uint8Array(4096);
  for (let i = 0; i < audioBytes.length; i++) audioBytes[i] = (i * 31 + 17) & 0xff;
  const audioPin = await preparePin(audioBytes, "audio/mpeg");
  hosted.pins.set(audioPin.uri, audioBytes);

  const postId = hashText("upgrade-fixture-original-post-4") as Hex;
  const lyricsObj = createLyrics(
    {
      chainId: 6343,
      postsContract: input.config.postsContract,
      communityId: input.config.communityId,
      postId,
    },
    "First line of the preserved song\nSecond line survives upgrade",
    "en",
  );
  const lyricsBytes = new TextEncoder().encode(canonical(lyricsObj));
  const lyricsPin = await preparePin(lyricsBytes, "application/json");
  hosted.pins.set(lyricsPin.uri, lyricsBytes);

  const reservationId = hashText("upgrade-fixture-reservation") as Hex;
  const recordingId = hashText("upgrade-fixture-recording") as Hex;
  const intentObj = {
    communityId: input.config.communityId,
    postId,
    reservationId,
    recordingId,
  };
  const intentJson = canonical(intentObj);
  const intentSha256 = hashText(intentJson) as Hex;

  const postManifest = validatePost({
    schema: "pirate.community-post/4" as const,
    chainId: 6343 as const,
    postsContract: input.config.postsContract,
    communityId: input.config.communityId,
    postId,
    authorId: sessionBody.authorId,
    kind: "song" as const,
    revision: 1,
    configurationRevision: input.config.configurationRevision,
    publishedAt: hosted.state.clock,
    title: "Preserved Signal",
    language: "en",
    rating: "general" as const,
    media: [
      {
        role: "audio" as const,
        uri: audioPin.uri,
        sha256: audioPin.sha256,
        byteLength: audioBytes.byteLength,
        mediaType: "audio/mpeg" as const,
      },
      {
        role: "lyrics" as const,
        uri: lyricsPin.uri,
        sha256: lyricsPin.sha256,
        byteLength: lyricsBytes.byteLength,
        mediaType: "application/json" as const,
      },
    ],
    admission: {
      policyVersion: CATALOG_OWNER_POLICY_VERSION,
      policySha256: CATALOG_OWNER_POLICY_HASH,
      decision: "publish" as const,
      rating: "general" as const,
      coverDisplayed: false,
      evidenceSha256: hashText("upgrade-fixture-evidence") as Hex,
      automatedContent: "deferred" as const,
      declarationSource: "operator_declared" as const,
    },
    registration: ABSENT_REGISTRATION,
    terms: { revision: 1, allowsDerivatives: false },
    recognition: {
      namespace: input.config.policies.recognition!.namespace,
      profileSha256: input.config.policies.recognition!.sha256,
      intentSha256,
      reservationId,
      recordingId,
    },
  });
  const postManifestBytes = new TextEncoder().encode(canonical(postManifest));
  const postManifestPin = await preparePin(postManifestBytes, "application/json");
  hosted.pins.set(postManifestPin.uri, postManifestBytes);

  // Publish revision on the local Posts contract as the community publisher.
  const publishTxHash = await publisherWallet.sendTransaction({
    to: input.config.postsContract,
    data: encodeFunctionData({
      abi: postsAbi,
      functionName: "publishRevision",
      args: [
        input.config.communityId,
        postId,
        0n,
        BigInt(input.config.configurationRevision),
        sessionBody.authorId,
        0,
        postManifestPin.sha256,
        postManifestPin.uri,
      ],
    }),
  });
  await hosted.mine();
  const publishReceipt = await hosted.client.getTransactionReceipt({ hash: publishTxHash });
  assert.equal(publishReceipt.status, "success");

  // Populate D1 media_submissions, publication_jobs, and publication_catalog_obligations (as real gen-1 publish does).
  const submissionId = "11111111-1111-4111-8111-111111111111";
  const jobId = "22222222-2222-4222-8222-222222222222";
  const nowSec = hosted.state.clock;
  await runtime.media.put(`submissions/${submissionId}/audio.mp3`, audioBytes, {
    httpMetadata: { contentType: "audio/mpeg" },
  });
  await runtime.db.batch([
    runtime.db
      .prepare(
        `INSERT INTO media_submissions(
          submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
          metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
          object_key,upload_state,object_etag,created_at,sealed_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        submissionId,
        sessionBody.accountId,
        sessionBody.authorId,
        postId,
        "idem-upgrade-fixture-1",
        hashText("req-upgrade-fixture-1"),
        JSON.stringify({
          title: postManifest.title,
          language: postManifest.language,
          rating: postManifest.rating,
          lyricsText: lyricsObj.sourceText,
        }),
        ownerWallet,
        JSON.stringify({ mode: "owner_curated" }),
        audioPin.sha256,
        audioBytes.byteLength,
        `submissions/${submissionId}/audio.mp3`,
        "sealed",
        "etag-upgrade-fixture-1",
        nowSec,
        nowSec,
      ),
    runtime.db
      .prepare(
        `INSERT INTO publication_jobs(
          job_id,submission_id,input_hash,authority_json,phase,
          progress_json,revision,due_at,created_at,updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        jobId,
        submissionId,
        hashText("job-input-upgrade-fixture-1"),
        JSON.stringify({ policy: { version: CATALOG_OWNER_POLICY_VERSION } }),
        "publication",
        JSON.stringify({ transactionHash: publishTxHash }),
        1,
        nowSec,
        nowSec,
        nowSec,
      ),
    runtime.db
      .prepare(
        `INSERT INTO publication_catalog_obligations(
          job_id,intent_json,intent_sha256,reservation_id,state,posting_json,chain_receipt_json,promotion_receipt_json
        ) VALUES(?,?,?,?,?,?,?,?)`,
      )
      .bind(
        jobId,
        intentJson,
        intentSha256,
        reservationId,
        "complete",
        JSON.stringify({ postId, transactionHash: publishTxHash }),
        JSON.stringify({ transactionHash: publishTxHash, status: "success" }),
        JSON.stringify({ promoted: true, reservationId }),
      ),
    runtime.db
      .prepare("UPDATE publication_jobs SET phase='published', updated_at=? WHERE job_id=?")
      .bind(nowSec, jobId),
  ]);

  // Verify gen-1 serves the populated song, proof, audio range, session, and profile before upgrade.
  const preFeed = await linuxApplication.fetch(new Request(origin + "/api/feed"), gen1Env as never);
  assert.equal(preFeed.status, 200, await preFeed.clone().text());
  const preFeedJson = (await preFeed.json()) as { posts: Array<{ manifest: { postId: string } }> };
  assert.equal(preFeedJson.posts.length, 1);
  assert.equal(preFeedJson.posts[0]!.manifest.postId, postId);

  const holder = await processIdentity(process.pid);
  assert(holder);
  const lease = await acquireOperation(
    join(root, "control"),
    "upgrade-op",
    installationId,
    { fromGeneration: 1, toGeneration: 2 },
    holder.pidNamespace,
  );

  // Helper to sign a fresh controller approval over any generation/target/release binding.
  const signControllerApproval = async (
    generation: number,
    releaseArtifactDigest: Hex,
    releaseSourceDigest: Hex,
    targetDigest: string,
    signer = hosted.accounts.controller,
  ): Promise<Web2InstallationPlanCommitment> => {
    const unsigned = unsignedInstallationPlanCommitment({
      enrollmentId: draft.enrollment.enrollmentId,
      installationId: draft.enrollment.installationId,
      communityId: draft.enrollment.communityId,
      generation,
      planId: gen1PlanBody.planId,
      durableScope,
      releaseArtifactDigest,
      releaseSourceDigest,
      targetDigest,
      hostFingerprint,
    });
    const controllerSignature = await signer.signTypedData(
      installationPlanCommitmentTypedData(
        parseWeb2ProfileDocument(draft.enrollment.profile),
        unsigned,
      ),
    );
    return {
      schema: "pirate.web2-installation-plan-commitment/1",
      ...unsigned,
      controllerSignature,
    };
  };

  const gen1ControllerApproval = await signControllerApproval(
    1,
    gen1Bootstrap.body.artifactDigest as Hex,
    gen1Bootstrap.body.sourceDigest as Hex,
    gen1TargetDigest,
  );
  const gen2ControllerApproval = await signControllerApproval(
    2,
    gen2Bootstrap.body.artifactDigest as Hex,
    gen2Bootstrap.body.sourceDigest as Hex,
    gen2TargetDigest,
  );

  const makeUpgradeInputs = (
    overrides: Partial<Web2StatePreservingUpgradeInputs> = {},
  ): Web2StatePreservingUpgradeInputs => ({
    lease,
    trust,
    chain,
    now: () => Date.now(),
    priorPolicy: gen1Policy,
    successorBootstrap: gen2Bootstrap,
    successorPolicy: gen2Policy,
    controllerApproval: gen2ControllerApproval,
    signRelease: async (body) => signRecord(body, trust, privateKey),
    signApplicationRelease: async (body) => signRecord(body, trust, privateKey),
    signAdmission: async (body) => signRecord(body, trust, privateKey),
    signProfile: async (body) => signRecord(body, trust, privateKey),
    ...overrides,
  });

  return {
    root,
    planDir,
    runtimeDir,
    currentAdmissionFile,
    activationFile,
    activationJson,
    installationId,
    durableScope,
    hostFingerprint,
    origin,
    trust,
    privateKey,
    hosted,
    chain,
    runtime,
    draft,
    deployment,
    docker,
    lease,
    gen1Bootstrap,
    gen2Bootstrap,
    gen1Policy,
    gen2Policy,
    gen1PolicyBody,
    gen2PolicyBody,
    gen1TargetDigest,
    gen2TargetDigest,
    gen1MigrationPlan,
    gen2MigrationPlan,
    gen1ReleaseSha,
    gen2ReleaseSha,
    gen1PlanBody,
    originalJson,
    gen1ControllerApproval,
    gen2ControllerApproval,
    signControllerApproval,
    makeUpgradeInputs,
    makeAppEnv,
    sessionCookie,
    sessionBody,
    authHeaders,
    postId,
    audioBytes,
  };
}

test(
  "state-preserving upgrade (gen 1 -> gen 2) preserves immutable original, session, profile, post, media, publishing authority and serves exact mirror CID with public CORS",
  { timeout: 120_000 },
  async (t) => {
    const f = await createPopulatedGen1Fixture(t);

    const originalRowBefore = await f.runtime.db
      .prepare(
        "SELECT singleton, original_digest, original_json FROM native_application_original WHERE singleton=1",
      )
      .first<{ singleton: number; original_digest: string; original_json: string }>();
    assert(originalRowBefore);
    const originalFileBefore = await readFile(join(f.planDir, "web2-original.json"), "utf8");
    const activationFileBefore = await readFile(f.activationFile, "utf8");

    // Run full host-side state-preserving upgrade, running real maintenance.bootstrap.mjs in verifyAfterStart!
    let bootstrapResult: Record<string, unknown> | undefined;
    const outcome = await executeWeb2StatePreservingUpgrade(
      f.makeUpgradeInputs({
        verifyAfterStart: async ({ upgrade, release }) => {
          // Verify rendered Workerd config embeds BOTH immutable original AND signed upgrade AND COMMUNITY_MIRRORS_JSON.
          const capnp = renderFullNativeConfig(
            release.body.graph,
            "serve",
            "1".repeat(64),
            join(f.runtimeDir, "web2-original.json"),
            release.body.graph.socket,
            true,
            join(f.runtimeDir, "web2-upgrade.json"),
          );
          assert(capnp.includes('name="NATIVE_APPLICATION_ORIGINAL_JSON"'));
          assert(capnp.includes('name="NATIVE_APPLICATION_UPGRADE_JSON"'));
          assert(
            capnp.includes(
              `(name="COMMUNITY_MIRRORS_JSON",text=${JSON.stringify(JSON.stringify([QUALIFIED_MIRROR_CID]))})`,
            ),
          );

          // Run real maintenance.bootstrap.mjs initialize phase against the preserved D1 + R2!
          const initRes = await maintenanceBootstrap.fetch(
            new Request("http://localhost/initialize", { method: "POST" }),
            {
              DB: f.runtime.db,
              MEDIA: f.runtime.media,
              MIGRATION_PLAN_JSON: JSON.stringify(f.gen2MigrationPlan),
              NATIVE_APPLICATION_ORIGINAL_JSON: f.originalJson,
              NATIVE_APPLICATION_UPGRADE_JSON: nativeCanonical(upgrade),
            },
          );
          assert.equal(initRes.status, 200, await initRes.clone().text());
          bootstrapResult = (await initRes.json()) as Record<string, unknown>;
        },
      }),
    );

    assert.equal(outcome.generation, 2);
    assert.equal(outcome.previousGeneration, 1);
    assert.equal(bootstrapResult?.initialized, true);
    assert.equal(bootstrapResult?.upgraded, true);

    // Confirm immutable gen-1 original on disk and in D1 is 100% unchanged,
    // and existing native_business_bindings still reference the immutable original_digest!
    assert.equal(
      await readFile(join(f.planDir, "web2-original.json"), "utf8"),
      originalFileBefore,
    );
    assert.equal(await readFile(f.activationFile, "utf8"), activationFileBefore);
    const originalRowAfter = await f.runtime.db
      .prepare(
        "SELECT singleton, original_digest, original_json FROM native_application_original WHERE singleton=1",
      )
      .first<{ singleton: number; original_digest: string; original_json: string }>();
    assert.deepEqual(originalRowAfter, originalRowBefore);
    const sessionBindingAfter = await f.runtime.db
      .prepare(
        "SELECT kind, account_id, original_digest FROM native_business_bindings WHERE kind='session'",
      )
      .first<{ kind: string; account_id: string; original_digest: string }>();
    assert.deepEqual(sessionBindingAfter, {
      kind: "session",
      account_id: f.sessionBody.accountId,
      original_digest: originalRowBefore.original_digest,
    });

    // Confirm _pirate_web2_active_release binds original_digest -> gen 2 upgrade.
    const activeRow = await f.runtime.db
      .prepare(
        "SELECT original_digest, generation, upgrade_digest, release_sha256 FROM _pirate_web2_active_release WHERE singleton=1",
      )
      .first<{
        original_digest: string;
        generation: number;
        upgrade_digest: string;
        release_sha256: string;
      }>();
    assert.deepEqual(activeRow, {
      original_digest: originalRowBefore.original_digest,
      generation: 2,
      upgrade_digest: outcome.upgradeDigest,
      release_sha256: f.gen2ReleaseSha,
    });

    // Confirm host launch config binds upgradeDigest and minimumGeneration 2.
    const launchCfg = await readPrivateJSON<Record<string, unknown>>(
      join(f.planDir, "web2-launch.json"),
    );
    assert.equal(launchCfg.minimumGeneration, 2);
    assert.equal(launchCfg.upgradeDigest, outcome.upgradeDigest);

    // Simulate clean restart of gen-2: re-run maintenance.bootstrap.mjs idempotently!
    const upgradeOnDisk = await readPrivateJSON<Web2NativeUpgrade>(
      join(f.planDir, "web2-upgrade.json"),
    );
    const upgradeRaw = nativeCanonical(upgradeOnDisk);
    const verifiedUpgrade = await web2NativeUpgrade(upgradeRaw, f.originalJson);
    assert.equal(verifiedUpgrade.upgradeDigest, outcome.upgradeDigest);

    const restartInit = await maintenanceBootstrap.fetch(
      new Request("http://localhost/initialize", { method: "POST" }),
      {
        DB: f.runtime.db,
        MEDIA: f.runtime.media,
        MIGRATION_PLAN_JSON: JSON.stringify(f.gen2MigrationPlan),
        NATIVE_APPLICATION_ORIGINAL_JSON: f.originalJson,
        NATIVE_APPLICATION_UPGRADE_JSON: upgradeRaw,
      },
    );
    assert.equal(restartInit.status, 200, await restartInit.clone().text());

    // Exercise restarted gen-2 application through services/linux-community.ts!
    const gen2Env = f.makeAppEnv({
      NATIVE_APPLICATION_UPGRADE_JSON: upgradeRaw,
      COMMUNITY_MIRRORS_JSON: JSON.stringify([QUALIFIED_MIRROR_CID]),
    });

    // 1) Public client bootstrap advertises exact qualified mirror CID + public CORS without credentials.
    const clientRes = await linuxApplication.fetch(
      new Request(f.origin + "/.well-known/pirate-client.json", {
        headers: { origin: "https://jazleeuw.eth.limo" },
      }),
      gen2Env as never,
    );
    assert.equal(clientRes.status, 200, await clientRes.clone().text());
    assert.equal(clientRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(clientRes.headers.get("access-control-allow-credentials"), null);
    const clientJson = (await clientRes.json()) as { canonicalOrigin: string; mirrors: string[] };
    assert.equal(clientJson.canonicalOrigin, f.origin);
    assert.deepEqual(clientJson.mirrors, [QUALIFIED_MIRROR_CID]);

    // 2) Public community, feed, authors, and post proof survive restart with public CORS.
    const communityRes = await linuxApplication.fetch(
      new Request(f.origin + "/api/public/community", {
        headers: { origin: "https://jazleeuw.eth.limo" },
      }),
      gen2Env as never,
    );
    assert.equal(communityRes.status, 200);
    assert.equal(communityRes.headers.get("access-control-allow-origin"), "*");

    const feedRes = await linuxApplication.fetch(
      new Request(f.origin + "/api/feed", {
        headers: { origin: "https://jazleeuw.eth.limo" },
      }),
      gen2Env as never,
    );
    assert.equal(feedRes.status, 200, await feedRes.clone().text());
    assert.equal(feedRes.headers.get("access-control-allow-origin"), "*");
    const feedJson = (await feedRes.json()) as {
      posts: Array<{ manifest: { postId: string; title: string; schema: string } }>;
    };
    assert.equal(feedJson.posts.length, 1);
    assert.equal(feedJson.posts[0]!.manifest.postId, f.postId);
    assert.equal(feedJson.posts[0]!.manifest.schema, "pirate.community-post/4");

    const authorsRes = await linuxApplication.fetch(
      new Request(f.origin + `/api/public/authors?ids=${f.sessionBody.authorId}`, {
        headers: { origin: "https://jazleeuw.eth.limo" },
      }),
      gen2Env as never,
    );
    assert.equal(authorsRes.status, 200, await authorsRes.clone().text());
    assert.equal(authorsRes.headers.get("access-control-allow-origin"), "*");
    const authorsJson = (await authorsRes.json()) as {
      schema: string;
      profiles: Array<{ authorId: string; displayName: string; bio: string }>;
    };
    assert.equal(authorsJson.schema, "pirate.community-profile-list/1");
    assert.equal(authorsJson.profiles.length, 1);
    assert.equal(authorsJson.profiles[0]!.authorId, f.sessionBody.authorId);
    assert.equal(authorsJson.profiles[0]!.displayName, "Community Founder");

    const proofRes = await linuxApplication.fetch(
      new Request(f.origin + `/api/public/posts/${f.postId}/proof`, {
        headers: { origin: "https://jazleeuw.eth.limo" },
      }),
      gen2Env as never,
    );
    assert.equal(proofRes.status, 200, await proofRes.clone().text());
    assert.equal(proofRes.headers.get("access-control-allow-origin"), "*");

    // 3) Public audio serves exact HTTP 206 byte ranges (initial + mid-file seek) without cookies!
    for (const [start, end] of [
      [0, 1023],
      [1024, 2047],
    ] as const) {
      const audioRes = await linuxApplication.fetch(
        new Request(f.origin + `/api/public/posts/${f.postId}/audio`, {
          headers: {
            origin: "https://jazleeuw.eth.limo",
            range: `bytes=${start}-${end}`,
          },
        }),
        gen2Env as never,
      );
      assert.equal(audioRes.status, 206, `range ${start}-${end}`);
      assert.equal(audioRes.headers.get("access-control-allow-origin"), "*");
      assert.equal(audioRes.headers.get("access-control-allow-credentials"), null);
      const slice = new Uint8Array(await audioRes.arrayBuffer());
      assert.deepEqual(slice, f.audioBytes.subarray(start, end + 1));
    }

    // 4) Pre-upgrade session cookie and saved owner profile survive restart WITHOUT CORS!
    const sessionRes = await linuxApplication.fetch(
      new Request(f.origin + "/api/session", {
        headers: { cookie: f.sessionCookie },
      }),
      gen2Env as never,
    );
    assert.equal(sessionRes.status, 200, await sessionRes.clone().text());
    assert.equal(sessionRes.headers.get("access-control-allow-origin"), null);
    const resumedSession = (await sessionRes.json()) as {
      authenticated: boolean;
      authorId: string;
      mossAddress: string;
      publisher: boolean;
    };
    assert.equal(resumedSession.authenticated, true);
    assert.equal(resumedSession.authorId, f.sessionBody.authorId);
    assert.equal(resumedSession.mossAddress, f.sessionBody.mossAddress);
    assert.equal(resumedSession.publisher, true);

    const ownerProfileRes = await linuxApplication.fetch(
      new Request(f.origin + "/api/profile/owner", {
        headers: { cookie: f.sessionCookie },
      }),
      gen2Env as never,
    );
    assert.equal(ownerProfileRes.status, 200, await ownerProfileRes.clone().text());
    assert.equal(ownerProfileRes.headers.get("access-control-allow-origin"), null);
    const ownerProfile = (await ownerProfileRes.json()) as {
      accountId: string;
      profile: { displayName: string; bio: string };
    };
    assert.equal(ownerProfile.accountId, f.sessionBody.accountId);
    assert.equal(ownerProfile.profile.displayName, "Community Founder");
    assert.equal(
      ownerProfile.profile.bio,
      "Original catalog song recorded before generation upgrade.",
    );

    // 5) Publishing binding (WEB2_PUBLISHING_ACTIVATION_JSON + CATALOG_ACCOUNT_FENCE) remains active after restart!
    const capRes = await linuxApplication.fetch(
      new Request(f.origin + "/api/capabilities", {
        headers: { cookie: f.sessionCookie },
      }),
      gen2Env as never,
    );
    assert.equal(capRes.status, 200, await capRes.clone().text());
    assert.equal(capRes.headers.get("access-control-allow-origin"), null);
    const caps = (await capRes.json()) as { publication: boolean; upload: boolean };
    assert.equal(caps.publication, true);
    assert.equal(caps.upload, true);
  },
);

test(
  "interrupted upgrade recovers across lost stop, rollback-from-stopped, lost rm, lost create, conflicting journal refusal, and idempotent D1 restart",
  { timeout: 120_000 },
  async (t) => {
    const f = await createPopulatedGen1Fixture(t);

    // 1) Lost stop reply: Docker stops gen-1 container, then returns exit 1.
    const s0 = await f.docker.readState();
    await f.docker.writeState({ ...s0, injectLostReply: "stop" });
    await assert.rejects(executeWeb2StatePreservingUpgrade(f.makeUpgradeInputs()));
    const afterLostStop = await f.docker.readState();
    assert.equal(afterLostStop.counts.stop, 1);
    assert.equal(afterLostStop.containers[0]!.State.Running, false);

    // Journal is in "stopping" phase; conflicting target generation must refuse!
    const wrongGenPolicy = signRecord(
      { ...f.gen2PolicyBody, generation: 3 },
      f.trust,
      f.privateKey,
    );
    const wrongGenApproval = await f.signControllerApproval(
      3,
      f.gen2Bootstrap.body.artifactDigest as Hex,
      f.gen2Bootstrap.body.sourceDigest as Hex,
      f.gen2TargetDigest,
    );
    await assert.rejects(
      executeWeb2StatePreservingUpgrade(
        f.makeUpgradeInputs({
          successorPolicy: wrongGenPolicy,
          controllerApproval: wrongGenApproval,
        }),
      ),
      /web2_upgrade_journal_conflict/,
    );

    // 2) Retry reconciles the stopped container WITHOUT issuing a second stop, then inject lost rm reply!
    const s1 = await f.docker.readState();
    await f.docker.writeState({ ...s1, injectLostReply: "rm" });
    // First test rollback from "stopped" by stopping right after barrier via a fresh fixture check below,
    // here proceed through lost rm -> lost create -> completion.
    await assert.rejects(executeWeb2StatePreservingUpgrade(f.makeUpgradeInputs()));
    const afterLostRm = await f.docker.readState();
    assert.equal(afterLostRm.counts.stop, 1, "must not repeat stop when container already cleanly stopped");
    assert.equal(afterLostRm.counts.rm, 1);
    assert.equal(afterLostRm.containers.length, 0);

    // Once prior container is retired, rollbackStoppedWeb2Upgrade MUST refuse (forward-only past point of no return).
    await assert.rejects(
      rollbackStoppedWeb2Upgrade({
        lease: f.lease,
        trust: f.trust,
        priorPolicy: f.gen1Policy,
        now: () => Date.now(),
      }),
      /web2_upgrade_rollback_past_point_of_no_return/,
    );

    // 3) Retry reconciles missing prior container without second rm, commits files, then hits lost create reply!
    const s2 = await f.docker.readState();
    await f.docker.writeState({ ...s2, injectLostReply: "create" });
    await assert.rejects(executeWeb2StatePreservingUpgrade(f.makeUpgradeInputs()));
    const afterLostCreate = await f.docker.readState();
    assert.equal(afterLostCreate.counts.rm, 1, "must not repeat rm when prior container already gone");
    assert.equal(afterLostCreate.counts.create, 1);
    assert.equal(afterLostCreate.containers.length, 1);
    assert.equal(afterLostCreate.containers[0]!.State.Status, "created");

    // 4) Final retry reconciles the already-created gen-2 container WITHOUT duplicate create and starts cleanly!
    const completed = await executeWeb2StatePreservingUpgrade(f.makeUpgradeInputs());
    const finalDocker = await f.docker.readState();
    assert.equal(finalDocker.counts.create, 1, "must not repeat create after lost create reply");
    assert.equal(finalDocker.counts.start, 1);
    assert.equal(finalDocker.containers.length, 1);
    assert.equal(finalDocker.containers[0]!.State.Running, true);
    assert.equal(completed.generation, 2);

    // 5) Separate fixture check: safe rollback from "stopped" restores untouched gen-1 running.
    const f2 = await createPopulatedGen1Fixture(t);
    const f2s = await f2.docker.readState();
    await f2.docker.writeState({ ...f2s, injectLostReply: "stop" });
    await assert.rejects(executeWeb2StatePreservingUpgrade(f2.makeUpgradeInputs()));
    // Reconcile stopped state into journal by failing right before retire via rollback from stopping/stopped:
    await rollbackStoppedWeb2Upgrade({
      lease: f2.lease,
      trust: f2.trust,
      priorPolicy: f2.gen1Policy,
      now: () => Date.now(),
    });
    const rolledBack = await f2.docker.readState();
    assert.equal(rolledBack.containers.length, 1);
    assert.equal(rolledBack.containers[0]!.State.Running, true);
    assert.equal(rolledBack.counts.rm, 0);
    await assert.rejects(
      readPrivateJSON<Web2UpgradeJournal>(join(f2.planDir, "web2-upgrade-journal.json")),
      { code: "ENOENT" },
    );
  },
);

test(
  "refuses invalid authority, foreign trust, malformed mirrors, schema drift, downgrade, and uninitialized upgrade without corrupting state",
  { timeout: 120_000 },
  async (t) => {
    const f = await createPopulatedGen1Fixture(t);

    // 1) Reused gen-1 controller signature refused with ZERO container stops.
    await assert.rejects(
      executeWeb2StatePreservingUpgrade(
        f.makeUpgradeInputs({ controllerApproval: f.gen1ControllerApproval }),
      ),
      /web2_installation_review_changed|controller_proof_invalid/,
    );
    assert.equal((await f.docker.readState()).counts.stop, 0);

    // 2) Wrong signer (non-controller) signature over gen-2 binding refused with ZERO stops.
    const stranger = privateKeyToAccount(`0x${"77".repeat(32)}`);
    const forgedApproval = await f.signControllerApproval(
      2,
      f.gen2Bootstrap.body.artifactDigest as Hex,
      f.gen2Bootstrap.body.sourceDigest as Hex,
      f.gen2TargetDigest,
      stranger,
    );
    await assert.rejects(
      executeWeb2StatePreservingUpgrade(
        f.makeUpgradeInputs({ controllerApproval: forgedApproval }),
      ),
      /controller_proof_invalid/,
    );
    assert.equal((await f.docker.readState()).counts.stop, 0);

    // 3) Foreign trust anchor refused with ZERO stops.
    const foreignKeys = generateKeyPairSync("ed25519");
    const foreignTrust: TrustAnchor = {
      keyId: "foreign-issuer",
      spki: foreignKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    };
    await assert.rejects(
      executeWeb2StatePreservingUpgrade(f.makeUpgradeInputs({ trust: foreignTrust })),
      /record_issuer_mismatch|web2_native_upgrade_foreign_trust/,
    );
    assert.equal((await f.docker.readState()).counts.stop, 0);

    // 4) Non-increasing generation and malformed COMMUNITY_MIRRORS_JSON refused with ZERO stops.
    const badMirrorPolicy = signRecord(
      {
        ...f.gen2PolicyBody,
        graph: {
          ...f.gen2PolicyBody.graph,
          applicationBindings: [
            { name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify(["https://not-a-cid.example"]) },
          ],
        },
      },
      f.trust,
      f.privateKey,
    );
    await assert.rejects(
      executeWeb2StatePreservingUpgrade(
        f.makeUpgradeInputs({ successorPolicy: badMirrorPolicy }),
      ),
      /invalid_community_mirrors/,
    );
    assert.equal((await f.docker.readState()).counts.stop, 0);

    // 4b) Populated-state lineage precheck refusal fails closed with ZERO stops.
    await assert.rejects(
      executeWeb2StatePreservingUpgrade(
        f.makeUpgradeInputs({
          verifyPopulatedStateBeforeStop: async () => {
            throw new Error("web2_upgrade_populated_lineage_mismatch");
          },
        }),
      ),
      /web2_upgrade_populated_lineage_mismatch/,
    );
    assert.equal((await f.docker.readState()).counts.stop, 0);

    // 5) Passing gen-2 NATIVE_APPLICATION_UPGRADE_JSON to linuxApplication BEFORE D1 upgrade refuses!
    const completed = await executeWeb2StatePreservingUpgrade(f.makeUpgradeInputs());
    const upgradeOnDisk = await readPrivateJSON<Web2NativeUpgrade>(
      join(f.planDir, "web2-upgrade.json"),
    );
    const upgradeRaw = nativeCanonical(upgradeOnDisk);
    assert.equal(completed.generation, 2);

    const uninitRes = await linuxApplication.fetch(
      new Request(f.origin + "/.well-known/pirate-client.json"),
      f.makeAppEnv({
        NATIVE_APPLICATION_UPGRADE_JSON: upgradeRaw,
        COMMUNITY_MIRRORS_JSON: JSON.stringify([QUALIFIED_MIRROR_CID]),
      }) as never,
    );
    assert.equal(uninitRes.status, 503);
    assert.deepEqual(await uninitRes.json(), {
      error: "web2_native_upgrade_uninitialized",
    });

    // 6) Unauthorized DDL table added before D1 upgrade causes upgradeWeb2Schema to refuse cleanly!
    await f.runtime.db.prepare("CREATE TABLE unauthorized_drift(id TEXT)").run();
    await assert.rejects(
      upgradeWeb2Schema(f.runtime.db, f.gen2MigrationPlan.web2Schema, {
        previousReleaseSha256: f.gen1ReleaseSha,
        releaseSha256: f.gen2ReleaseSha,
        originalRaw: f.originalJson,
        upgradeRaw,
        migrations: f.gen2MigrationPlan.migrations,
      }),
      /web2_schema_refusal|CHECK constraint failed/,
    );
    await f.runtime.db.prepare("DROP TABLE unauthorized_drift").run();

    // Now run genuine D1 upgrade via maintenance.bootstrap.mjs!
    const okInit = await maintenanceBootstrap.fetch(
      new Request("http://localhost/initialize", { method: "POST" }),
      {
        DB: f.runtime.db,
        MEDIA: f.runtime.media,
        MIGRATION_PLAN_JSON: JSON.stringify(f.gen2MigrationPlan),
        NATIVE_APPLICATION_ORIGINAL_JSON: f.originalJson,
        NATIVE_APPLICATION_UPGRADE_JSON: upgradeRaw,
      },
    );
    assert.equal(okInit.status, 200, await okInit.clone().text());

    // 7) Downgrade attempt (booting gen-1 without NATIVE_APPLICATION_UPGRADE_JSON) fails closed!
    await assert.rejects(
      maintenanceBootstrap.fetch(
        new Request("http://localhost/initialize", { method: "POST" }),
        {
          DB: f.runtime.db,
          MEDIA: f.runtime.media,
          MIGRATION_PLAN_JSON: JSON.stringify(f.gen1MigrationPlan),
          NATIVE_APPLICATION_ORIGINAL_JSON: f.originalJson,
        },
      ),
      /Migration ledger changed/,
    );

    const downgradeAppRes = await linuxApplication.fetch(
      new Request(f.origin + "/api/session", {
        headers: { cookie: f.sessionCookie },
      }),
      f.makeAppEnv() as never,
    );
    assert.equal(downgradeAppRes.status, 503);
    assert.deepEqual(await downgradeAppRes.json(), {
      error: "web2_native_upgrade_required",
    });
  },
);
