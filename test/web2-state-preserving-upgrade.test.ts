// Offline populated-state qualification for same-installation Linux Web2 upgrades:
// wires the supported installed operator CLI (normal control lease + managed key
// agent + signed inputs, zero fixture callbacks) against a real out-of-process
// disposable TLS container with persisted D1/R2 across cold restart, interrupted
// upgrade retries, completion-tail file-write boundaries, durable rollback, and
// fail-closed negative controls.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  connect as createNetConnection,
  createServer as createNetServer,
} from "node:net";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { request as httpsRequest } from "node:https";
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
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import {
  createWalletClient,
  encodeFunctionData,
  http,
  keccak256,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import {
  acquireOperation,
  hash,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import { startPairedOperator } from "../deploy/linux/bootstrap-local-target.ts";
import { type NativeGraph } from "../deploy/linux/full-native-config.ts";
import { createWeb2BootstrapInstallation } from "../deploy/linux/web2-service.ts";
import { resolveWeb2ServiceBootCommand } from "../deploy/linux/web2-service-boot.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import {
  canonicalDigest,
  evidenceId,
  readPrivateJSON,
  signRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type {
  FullRelease,
  Web2BootstrapRelease,
} from "../deploy/linux/installed-release.ts";
import {
  createLocalController,
  type InstalledContainer,
  type InstalledTarget,
} from "../deploy/linux/local-target-controller.ts";
import maintenanceBootstrap from "../deploy/linux/maintenance.bootstrap.mjs";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
  type Web2SigningAdmission,
} from "../deploy/linux/managed-key-channel.ts";
import { openCommunitySpeechVault } from "../deploy/linux/community-speech-bootstrap.ts";
import type { InstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { validateProductionWeb2BootstrapConfiguration } from "../deploy/linux/web2-production-bootstrap.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import {
  renderPublicIngress,
  type PublicIngress,
} from "../deploy/linux/public-ingress.ts";
import {
  upgradeWeb2Schema,
  type Web2SchemaPlan,
} from "../deploy/linux/web2-initialization.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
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
  assertNoInProgressWeb2Upgrade,
  deriveWeb2SuccessorInputs,
  executeWeb2StatePreservingUpgrade,
  inspectWeb2UpgradeStatus,
  isKnownLegacy17KeyCompatibleBootstrapRelease,
  restoreWeb2PreMigrationBackup,
  type CompletedWeb2UpgradeReceipt,
  type Web2RestoreCompletedReceipt,
  type Web2RestoreOutcome,
  type Web2RestorePhase,
  type Web2StatePreservingUpgradeOutcome,
  type Web2UpgradeJournal,
  type Web2UpgradeOfflineStatus,
} from "../deploy/linux/web2-state-preserving-upgrade.ts";
import type { Web2UpgradeOperationConfiguration } from "../deploy/linux/web2-upgrade-cli.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import {
  enrollmentDocument,
  policyDocument,
} from "../packages/community/hosted-enrollment.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import {
  nativeCanonical,
  nativeDigest,
} from "../packages/community/native-business-binding.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import {
  ABSENT_REGISTRATION,
  validatePost,
} from "../packages/community/post-manifest.ts";
import {
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  installationPlanCommitmentTypedData,
  unsignedInstallationPlanCommitment,
  type Web2InstallationPlanCommitment,
} from "../packages/community/web2-installation-commitment.ts";
import {
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../packages/community/web2-native-business-binding.ts";
import { web2PublishingActivationBodyFor } from "../packages/community/web2-publishing-activation.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../packages/community-setup/linux-web2-profile.ts";
import {
  ownerGrantDigest,
  validateOwnerGrant,
} from "../packages/release/owner-grant.ts";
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
const DISPOSABLE_CONTAINER_SCRIPT = join(
  process.cwd(),
  "test/fixtures/disposable-web2-container.ts",
);
const OPERATOR_CLI_SCRIPT = join(
  process.cwd(),
  "deploy/linux/web2-upgrade-cli.ts",
);

const OVERLAY_PATHS = [
  "packages/community/catalog-phase-rebuild.sql",
  "packages/community/catalog-obligation.sql",
  "packages/community/native-business.sql",
];

async function reserveLoopbackPort(): Promise<number> {
  const srv = createNetServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve());
  });
  const address = srv.address();
  assert(address && typeof address === "object");
  const port = address.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function generateSelfSignedTls(
  directory: string,
  serverName: string,
): Promise<{ keyFile: string; certificateFile: string; caSha256: string }> {
  const keyFile = join(directory, "tls.key");
  const certificateFile = join(directory, "tls.crt");
  await execFileAsync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyFile,
    "-out",
    certificateFile,
    "-days",
    "1",
    "-nodes",
    "-subj",
    `/CN=${serverName}`,
    "-addext",
    `subjectAltName=DNS:${serverName},IP:127.0.0.1`,
  ]);
  await chmod(keyFile, 0o600);
  await chmod(certificateFile, 0o600);
  const caSha256 = hash(await readFile(certificateFile));
  return { keyFile, certificateFile, caSha256 };
}

async function loadMigrationAndSchemaPlan(
  releaseSha256: string,
  options: { privateDance?: boolean; overlayCommit?: string } = {},
) {
  const migrationDir = join(
    process.cwd(),
    "apps/community-wizard/infra/migrations",
  );
  const allFiles = options.overlayCommit
    ? (
        await execFileAsync(
          "git",
          [
            "ls-tree",
            "--name-only",
            `${options.overlayCommit}:apps/community-wizard/infra/migrations`,
          ],
          { maxBuffer: 4 * 1024 * 1024 },
        )
      ).stdout
        .trim()
        .split("\n")
        .filter((name) => name.endsWith(".sql"))
        .sort()
    : (await readdir(migrationDir))
        .filter((name) => name.endsWith(".sql"))
        .sort();
  const files = communityMigrations(allFiles, {
    rewards: true,
    ownerPublishing: true,
    v4: true,
    rewardClosure: true,
    media: true,
    dance: true,
    ...(options.privateDance ? { privateDance: true } : {}),
  });
  const { stdout: migOut } = await execFileAsync(
    "/usr/bin/python3",
    [
      "-B",
      "deploy/linux/split-migrations.py",
      migrationDir,
      JSON.stringify(files),
    ],
    { maxBuffer: 4 * 1024 * 1024 },
  );
  let overlays: Web2SchemaPlan["overlays"];
  if (options.overlayCommit) {
    const separators = [
      "-- catalog-phase-statement\n",
      "-- catalog-obligation-statement\n",
      "-- native-transition-statement\n",
    ] as const;
    overlays = await Promise.all(
      OVERLAY_PATHS.map(async (name, idx) => {
        const { stdout: sql } = await execFileAsync(
          "git",
          ["show", `${options.overlayCommit}:${name}`],
          { maxBuffer: 4 * 1024 * 1024 },
        );
        const sep = separators[idx]!;
        const parts = sql.split(sep);
        const statements = parts
          .map((p, i) => (i === 0 ? p : sep + p))
          .filter((s) => s.trim());
        return { name, sha256: hash(sql), sql, statements };
      }),
    );
  } else {
    const { stdout: overlayOut } = await execFileAsync(
      "/usr/bin/python3",
      [
        "-B",
        "deploy/linux/split-migrations.py",
        process.cwd(),
        JSON.stringify(OVERLAY_PATHS),
        "web2-first-song/1",
      ],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    overlays = JSON.parse(overlayOut);
  }
  const migrations = JSON.parse(migOut) as Array<{
    name: string;
    sha256: string;
    sql: string;
    statements: string[];
  }>;
  const web2Schema: Web2SchemaPlan = {
    schema: "pirate.linux-web2-schema/1",
    overlays,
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
  overrideBootstrapModuleBytes?: Uint8Array,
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
  if (overrideBootstrapModuleBytes !== undefined) {
    files.set(
      "source/deploy/linux/web2-production-bootstrap.ts",
      overrideBootstrapModuleBytes,
    );
  } else if (marker !== "gen1") {
    files.set(
      "source/deploy/linux/web2-production-bootstrap.ts",
      await readFile(
        new URL("../deploy/linux/web2-production-bootstrap.ts", import.meta.url),
      ),
    );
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
  for (const path of files.keys())
    await chmod(
      join(releaseRoot, path),
      path === "toolchain/node" ? 0o555 : 0o444,
    );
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
  containerScript: string;
  logFile: string;
  availableImages: string[];
  containers: StubContainerRecord[];
  counts: { create: number; start: number; stop: number; rm: number };
  injectLostReply?: "stop" | "rm" | "create" | "start" | null;
  injectRefusalNoEffect?: "stop" | "rm" | "create" | "start" | null;
  injectConfigDriftImage?: string | null;
  injectStartFailure?: boolean;
  injectRaceStartAfterNextInspect?: string | null;
}

/** Disposable Docker CLI stub that actually spawns and terminates out-of-process
 * disposable-web2-container.ts OS processes on start/stop, reports real process
 * liveness on inspect, and supports exact failure/lost-reply injection. */
async function createUpgradeDockerStub(
  root: string,
  initial: UpgradeDockerState,
) {
  const statePath = join(root, "docker-upgrade-state.json");
  await writeFile(statePath, JSON.stringify(initial, null, 2) + "\n", {
    mode: 0o600,
  });
  const scriptPath = join(root, "fake-docker-upgrade");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const statePath = ${JSON.stringify(statePath)};
const read = () => JSON.parse(fs.readFileSync(statePath, "utf8"));
const write = (s) => fs.writeFileSync(statePath, JSON.stringify(s, null, 2) + "\\n");
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isAlive = (pid) => {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const refreshLiveness = (state) => {
  let dirty = false;
  for (const row of state.containers) {
    if (row.State.Running && !isAlive(row.State.Pid)) {
      row.State.Running = false;
      row.State.Status = "exited";
      row.State.Pid = 0;
      row.State.ExitCode = 1;
      dirty = true;
    }
  }
  if (dirty) write(state);
};
let args = process.argv.slice(2);
while (args.length && (args[0] === "--host" || args[0] === "--config")) args = args.slice(2);
const state = read();
refreshLiveness(state);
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
  const typeIdx = args.indexOf("--type");
  const inspectType = typeIdx >= 0 ? args[typeIdx + 1] : "container";
  const ids = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--type" || args[i] === "--format") { i++; continue; }
    ids.push(args[i]);
  }
  if (inspectType === "image") {
    const imgs = ids
      .filter((id) => (state.availableImages || []).includes(id))
      .map((id) => ({ Id: id, Config: {} }));
    if (imgs.length !== ids.length) {
      process.stderr.write("Error: No such image\\n");
      process.exit(1);
    }
    process.stdout.write(JSON.stringify(imgs) + "\\n");
    process.exit(0);
  }
  const rows = ids.map((id) => state.containers.find((c) => c.Id === id)).filter(Boolean);
  const snapshot = rows.map((row) => JSON.parse(JSON.stringify(row)));
  if (state.injectRaceStartAfterNextInspect) {
    const raced = rows.find((c) => c.Name === "/" + state.injectRaceStartAfterNextInspect && c.State.Status === "created");
    if (raced) {
      raced.State.Status = "exited";
      raced.State.Running = false;
      raced.State.Pid = 0;
      raced.State.StartedAt = new Date().toISOString();
      state.injectRaceStartAfterNextInspect = null;
      write(state);
    }
  }
  if (fmtIdx >= 0) {
    for (const row of snapshot) process.stdout.write(JSON.stringify(row) + "\\n");
  } else {
    process.stdout.write(JSON.stringify(snapshot) + "\\n");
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
  const isPreflightProbe = name.includes("-pf-");
  if (!isPreflightProbe && state.injectRefusalNoEffect === "create") {
    state.injectRefusalNoEffect = null;
    write(state);
    process.stderr.write("simulated no-effect create refusal\\n");
    process.exit(1);
  }
  if (!(state.availableImages || []).includes(image)) {
    process.stderr.write("Error: No such image: " + image + "\\n");
    process.exit(1);
  }
  if (state.containers.some((c) => c.Name === "/" + name)) {
    process.stderr.write("conflict: container name already exists\\n");
    process.exit(1);
  }
  const nonce = isPreflightProbe ? name : String(state.counts.create + 1);
  const id = crypto.createHash("sha256").update(name + ":" + image + ":" + nonce).digest("hex");
  if (!isPreflightProbe) state.counts.create++;
  const cfgObj = {
    Image: image,
    Entrypoint: [entrypoint],
    Cmd: cmd,
    User: user,
    Hostname: hostname,
    Labels: labels,
    ...(state.injectConfigDriftImage === image ? { Env: ["DRIFTED_DAEMON_ENV=1"] } : {}),
  };
  state.containers.push({
    Id: id,
    Name: "/" + name,
    Image: image,
    Config: cfgObj,
    HostConfig: { Privileged: false, ReadonlyRootfs: true, PidMode: "", RestartPolicy: { Name: "no" }, CapDrop: ["ALL"] },
    Mounts: mounts,
    State: { Status: "created", Running: false, Paused: false, Restarting: false, Dead: false, Pid: 0, ExitCode: 0, StartedAt: "" },
  });
  const lost = !isPreflightProbe && state.injectLostReply === "create";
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
  if (state.injectRefusalNoEffect === "stop") {
    state.injectRefusalNoEffect = null;
    write(state);
    process.stderr.write("simulated no-effect stop refusal\\n");
    process.exit(1);
  }
  if (row.State.Pid > 0 && isAlive(row.State.Pid)) {
    try { process.kill(row.State.Pid, "SIGTERM"); } catch {}
    const softDeadline = Date.now() + 8000;
    while (Date.now() < softDeadline && isAlive(row.State.Pid)) sleepMs(25);
    if (isAlive(row.State.Pid)) {
      try { process.kill(row.State.Pid, "SIGKILL"); } catch {}
      const hardDeadline = Date.now() + 2000;
      while (Date.now() < hardDeadline && isAlive(row.State.Pid)) sleepMs(20);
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
  const isPreflightProbe = state.containers[idx].Name.includes("-pf-");
  if (!isPreflightProbe && state.injectRefusalNoEffect === "rm") {
    state.injectRefusalNoEffect = null;
    write(state);
    process.stderr.write("simulated no-effect rm refusal\\n");
    process.exit(1);
  }
  if (!isPreflightProbe) state.counts.rm++;
  state.containers.splice(idx, 1);
  const lost = !isPreflightProbe && state.injectLostReply === "rm";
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
  if (state.injectStartFailure || state.injectRefusalNoEffect === "start") {
    state.injectStartFailure = false;
    if (state.injectRefusalNoEffect === "start") state.injectRefusalNoEffect = null;
    write(state);
    process.stderr.write("simulated container start failure\\n");
    process.exit(1);
  }
  const launchFile = row.Config.Cmd[row.Config.Cmd.length - 1];
  const logFd = fs.openSync(state.logFile, "a");
  const child = spawn(process.execPath, [state.containerScript, "--launch", launchFile], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: process.env,
  });
  fs.closeSync(logFd);
  child.unref();
  sleepMs(100);
  if (!isAlive(child.pid)) {
    process.stderr.write("disposable container exited immediately on start\\n");
    process.exit(1);
  }
  state.counts.start++;
  row.State.Status = "running";
  row.State.Running = true;
  row.State.Pid = child.pid;
  row.State.ExitCode = 0;
  row.State.StartedAt = new Date(Date.now() + state.counts.start * 1000).toISOString();
  const lost = state.injectLostReply === "start";
  if (lost) state.injectLostReply = null;
  write(state);
  if (lost) { process.stderr.write("simulated lost start reply\\n"); process.exit(1); }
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
      writeFile(statePath, JSON.stringify(next, null, 2) + "\n", {
        mode: 0o600,
      }),
    async stopAllProcesses() {
      try {
        const s = JSON.parse(
          await readFile(statePath, "utf8"),
        ) as UpgradeDockerState;
        for (const row of s.containers) {
          if (row.State.Pid > 0) {
            try {
              process.kill(row.State.Pid, "SIGTERM");
            } catch {}
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline) {
              try {
                process.kill(row.State.Pid, 0);
                await new Promise((r) => setTimeout(r, 25));
              } catch {
                break;
              }
            }
            try {
              process.kill(row.State.Pid, "SIGKILL");
            } catch {}
          }
        }
      } catch {
        /* Ignore cleanup errors. */
      }
    },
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
  upstreamPort: number,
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
    ingress: true,
    user: "1000:1000",
    argv,
    roles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    network: networkId,
    ports: [{ ip: "127.0.0.1", host: upstreamPort, container: 8443 }],
    mounts: [
      {
        source: stateRoots.database!,
        target: stateRoots.database!,
        readOnly: false,
      },
      {
        source: stateRoots.objects!,
        target: stateRoots.objects!,
        readOnly: false,
      },
      {
        source: stateRoots.jobs!,
        target: stateRoots.jobs!,
        readOnly: false,
      },
      {
        source: stateRoots.scheduler!,
        target: stateRoots.scheduler!,
        readOnly: false,
      },
      {
        source: stateRoots.readiness!,
        target: stateRoots.readiness!,
        readOnly: false,
      },
      { source: runtimeDir, target: runtimeDir, readOnly: false },
      { source: planDir, target: planDir, readOnly: true },
    ],
  };
}

async function httpsCall(input: {
  port: number;
  ca: Buffer;
  serverName: string;
  host: string;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: input.port,
        path: input.path,
        method: input.method ?? "GET",
        ca: input.ca,
        servername: input.serverName,
        rejectUnauthorized: true,
        timeout: 15_000,
        headers: {
          host: input.host,
          ...(input.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.once("error", reject);
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.once("error", reject);
    req.once("timeout", () => req.destroy(new Error("https_call_timeout")));
    if (input.body !== undefined) req.write(input.body);
    req.end();
  });
}

async function waitForUpstreamReady(
  port: number,
  ca: Buffer,
  serverName: string,
  host: string,
  timeoutMs = 20_000,
) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await httpsCall({
        port,
        ca,
        serverName,
        host,
        path: "/.well-known/pirate-client.json",
      });
      if (res.status === 200) return res;
      lastError = new Error(`unexpected_status:${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("upstream_never_ready");
}

function extractCookieHeader(
  headers: Record<string, string | string[] | undefined>,
): string {
  const raw = headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  assert(list.length > 0, "expected_set_cookie_header");
  return list.map((item) => item.split(";")[0]!).join("; ");
}

async function runOperatorCli(
  configPath: string,
  action:
    | "upgrade"
    | "rollback"
    | "status"
    | "restore-backup"
    | "abort-restore-pre-swap",
  extraArgs: string[] = [],
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        OPERATOR_CLI_SCRIPT,
        "--config",
        configPath,
        "--action",
        action,
        ...extraArgs,
      ],
      {
        maxBuffer: 4 * 1024 * 1024,
        timeout: 90_000,
        env: process.env,
      },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as {
      code?: number;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? "",
    };
  }
}

const SUPPORTED_NODE_ERRNOS: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ESRCH",
  "EEXIST",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
]);

const KNOWN_SAFE_CLI_ERROR_IDS: ReadonlySet<string> = new Set([
  "backend_command_failed_or_custody_uncertain",
  "backend_live_child_identity_unproved",
  "backend_private_file_required",
  "backend_private_directory_required",
  "backend_path_not_canonical",
  "backend_file_not_canonical",
  "backend_file_changed",
  "backend_custody_changed",
  "backend_custody_file_changed",
  "backend_process_lifetime_changed_during_observation",
  "record_issuer_mismatch",
  "record_signature_encoding",
  "record_signature_invalid",
  "managed_installed_binding_changed",
  "production_issuer_private_key_refused",
  "production_wrong_application_chain",
  "web2_installation_review_changed",
  "controller_proof_invalid",
  "install_authority_expired_during_read",
  "install_safe_view_unavailable",
  "install_current_authority_changed",
  "install_directory_unavailable",
  "install_posts_source_changed",
  "install_chain_reorganized",
  "original_install_registration_not_safe",
  "original_install_transaction_unavailable",
  "original_install_transaction_mismatch",
  "unadmitted_install_deployment",
  "web2_service_control_lock_not_reclaimable",
  "web2_service_control_owner_still_active",
  "web2_service_control_reclaim_mutex_failed",
  "web2_upgrade_policy_expired",
  "web2_upgrade_host_changed",
  "web2_upgrade_journal_conflict",
  "web2_upgrade_rollback_in_progress",
  "web2_upgrade_rollback_past_start_boundary",
  "web2_upgrade_rollback_successor_already_started",
  "web2_upgrade_service_boot_entry_mismatch",
  "web2_upgrade_service_speech_required",
  "web2_upgrade_service_speech_key_ref_reused",
  "web2_upgrade_managed_inputs_unavailable",
  "web2_upgrade_successor_bootstrap_module_mismatch",
  "web2_upgrade_legacy_17key_successor_boot_unsupported",
  "web2_upgrade_target_durable_mount_changed",
  "web2_upgrade_baseline_capture_failed",
  "web2_upgrade_baseline_client_unavailable",
  "web2_upgrade_baseline_community_unavailable",
  "web2_upgrade_baseline_feed_unavailable",
  "web2_upgrade_baseline_proof_unavailable",
  "web2_upgrade_baseline_audio_unavailable",
  "web2_upgrade_embedded_session_secret_refused",
  "web2_upgrade_cli_args_invalid",
  "web2_upgrade_cli_configuration_invalid",
  "web2_upgrade_cli_installation_mismatch",
  "successor_daemon_config_digest_mismatch",
  "invalid_community_mirrors",
  "key_channel_timeout",
  "key_channel_incomplete",
  "key_agent_changed",
  "key_agent_authentication_failed",
  "key_ref_denied",
]);

/** Extract only a known-safe nonsecret error identifier or supported Node errno
 * from the actual exception header or structured `code:` property in CLI stderr.
 * Ignores source snippets, file paths, stack frames, and unrecognized tokens. */
function extractNonSecretErrorId(stderr: string): string {
  const lines = stderr.split(/\r?\n/);
  let headerSafeId: string | undefined;
  let structuredSafeId: string | undefined;
  for (const rawLine of lines) {
    const propCode = rawLine.match(/^\s{2}code:\s+'([A-Za-z0-9_]+)',?$/);
    if (propCode?.[1]) {
      const code = propCode[1];
      if (SUPPORTED_NODE_ERRNOS.has(code)) return code;
      if (structuredSafeId === undefined && KNOWN_SAFE_CLI_ERROR_IDS.has(code)) {
        structuredSafeId = code;
      }
      continue;
    }
    if (/^\s/.test(rawLine)) continue;
    const errnoHeader = rawLine.match(
      /^(?:[A-Z][A-Za-z0-9]*Error):\s+([A-Z]{2,16}):\s/,
    );
    if (errnoHeader?.[1] && SUPPORTED_NODE_ERRNOS.has(errnoHeader[1])) {
      return errnoHeader[1];
    }
    const header = rawLine.match(
      /^(?:AssertionError|CommunityError|Error)(?:\s+\[([A-Za-z0-9_]+)\])?:\s+([a-z0-9_]+)\s*$/,
    );
    if (header) {
      const bracketCode = header[1];
      const messageToken = header[2]!;
      if (bracketCode && KNOWN_SAFE_CLI_ERROR_IDS.has(bracketCode)) {
        headerSafeId ??= bracketCode;
      } else if (KNOWN_SAFE_CLI_ERROR_IDS.has(messageToken)) {
        headerSafeId ??= messageToken;
      }
    }
  }
  return headerSafeId ?? structuredSafeId ?? "unknown_cli_error";
}

/** Assert a fault-injected CLI run failed for the intended Docker command error,
 * consumed its injected fault flag, and persisted the expected journal phase (or
 * deliberate absence) before any downstream assertions that could mask an earlier
 * refusal. */
async function assertInjectedDockerFailureReached(input: {
  label: string;
  result: { exitCode: number; stdout: string; stderr: string };
  docker: { readState: () => Promise<UpgradeDockerState> };
  injectedField: "injectLostReply" | "injectRefusalNoEffect" | "injectStartFailure";
  journalPath: string;
  expectedJournalPhase: Web2UpgradeJournal["phase"] | null;
}): Promise<Web2UpgradeJournal | undefined> {
  const errorId = extractNonSecretErrorId(input.result.stderr);
  assert.notEqual(
    input.result.exitCode,
    0,
    `${input.label}: expected non-zero CLI exit`,
  );
  assert.equal(
    errorId,
    "backend_command_failed_or_custody_uncertain",
    `${input.label}: expected injected docker command failure, got errorId=${errorId}`,
  );
  const postState = await input.docker.readState();
  if (input.injectedField === "injectStartFailure") {
    assert.equal(
      postState.injectStartFailure,
      false,
      `${input.label}: injectStartFailure was not consumed before exit (errorId=${errorId})`,
    );
  } else {
    assert.equal(
      postState[input.injectedField],
      null,
      `${input.label}: ${input.injectedField} was not consumed before exit (errorId=${errorId})`,
    );
  }
  if (input.expectedJournalPhase === null) {
    await assert.rejects(
      () => lstat(input.journalPath),
      { code: "ENOENT" },
      `${input.label}: expected journal absent (errorId=${errorId})`,
    );
    return undefined;
  }
  let journal: Web2UpgradeJournal;
  try {
    journal = await readPrivateJSON<Web2UpgradeJournal>(input.journalPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "READ_ERROR";
    assert.fail(
      `${input.label}: expected journal phase=${input.expectedJournalPhase}, but reading journal failed with ${code} (cli errorId=${errorId})`,
    );
  }
  assert.equal(
    journal.phase,
    input.expectedJournalPhase,
    `${input.label}: expected journal phase=${input.expectedJournalPhase}, got ${journal.phase} (cli errorId=${errorId})`,
  );
  return journal;
}

/** Assert a negative-control CLI run failed with the expected nonsecret refusal
 * identifier and expected journal phase (or deliberate absence). */
async function assertCliRefusal(input: {
  label: string;
  result: { exitCode: number; stdout: string; stderr: string };
  expectedErrorId: string | RegExp;
  journalPath: string;
  expectedJournalPhase: Web2UpgradeJournal["phase"] | null;
}): Promise<string> {
  const errorId = extractNonSecretErrorId(input.result.stderr);
  assert.notEqual(
    input.result.exitCode,
    0,
    `${input.label}: expected non-zero CLI exit`,
  );
  if (typeof input.expectedErrorId === "string") {
    assert.equal(
      errorId,
      input.expectedErrorId,
      `${input.label}: expected errorId=${input.expectedErrorId}, got ${errorId}`,
    );
  } else {
    assert.match(
      errorId,
      input.expectedErrorId,
      `${input.label}: expected errorId matching ${input.expectedErrorId}, got ${errorId}`,
    );
  }
  if (input.expectedJournalPhase === null) {
    await assert.rejects(
      () => lstat(input.journalPath),
      { code: "ENOENT" },
      `${input.label}: expected journal absent (errorId=${errorId})`,
    );
  } else {
    const journal = await readPrivateJSON<Web2UpgradeJournal>(input.journalPath);
    assert.equal(
      journal.phase,
      input.expectedJournalPhase,
      `${input.label}: expected journal phase=${input.expectedJournalPhase}, got ${journal.phase} (errorId=${errorId})`,
    );
  }
  return errorId;
}

async function createDisposableInstallationFixture(
  t: TestContext,
  options: { seedPost?: boolean; appendPrivateDance?: boolean } = {},
) {
  const seedPost = options.seedPost ?? true;
  const appendPrivateDance = options.appendPrivateDance ?? false;
  const baseTmp = await releaseSafeTempRoot();
  const root = await mkdtemp(join(baseTmp, "pirate-web2-upgrade-"));
  await chmod(root, 0o700);

  const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
  // Align Anvil clock slightly behind real wall clock so verifyWeb2PlanForSigning
  // (observedAt <= Date.now()/1000 && Date.now()/1000 - observedAt <= age) holds.
  hosted.state.clock = Math.floor(Date.now() / 1000) - 5;

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signingKey = privateKey.export({ format: "der", type: "pkcs8" });
  const trust: TrustAnchor = {
    keyId: "upgrade-fixture-host-issuer-v1",
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };

  const installationId = "linux-web2-upgrade-disposable";
  const durableScope = hash("durable-scope:" + installationId);
  const origin = "https://upgrade-disposable.example";
  const originHost = new URL(origin).host;
  const upstreamPort = await reserveLoopbackPort();
  const upstreamServerName = "pirate-app.internal";

  const dirs = {
    control: join(root, "control"),
    keyLease: join(root, "key-lease"),
    keyAgent: join(root, "key-agent"),
    web2Signing: join(root, "web2-signing"),
    secrets: join(root, "secrets"),
    plan: join(root, "plan"),
    admission: join(root, "admission"),
    state: join(root, "state"),
    database: join(root, "state/database"),
    objects: join(root, "state/objects"),
    jobs: join(root, "state/jobs"),
    scheduler: join(root, "state/scheduler"),
    readiness: join(root, "state/readiness"),
    runtime: join(root, "runtime"),
    maintenance: join(root, "maintenance"),
    resources: join(root, "resources"),
    output: join(root, "output"),
    dockerConfig: join(root, "docker-config"),
    ingressConfig: join(root, "ingress-config"),
    ingressData: join(root, "ingress-data"),
    gen1Release: join(root, "release-gen1"),
    gen2Release: join(root, "release-gen2"),
  };
  for (const dir of Object.values(dirs)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  const tls = await generateSelfSignedTls(dirs.secrets, upstreamServerName);
  const upstreamCa = await readFile(tls.certificateFile);
  const ingressHttpPort = await reserveLoopbackPort();
  const ingressHttpsPort = await reserveLoopbackPort();
  const ingressCertDir = join(dirs.secrets, "ingress-tls");
  await mkdir(ingressCertDir, { recursive: true, mode: 0o700 });
  const ingressTls = await generateSelfSignedTls(ingressCertDir, originHost);
  const ingressCa = await readFile(ingressTls.certificateFile);
  const ingressPkiDir = join(dirs.ingressData, "pki", "authorities", "local");
  await mkdir(ingressPkiDir, { recursive: true, mode: 0o700 });
  await writeFile(join(ingressPkiDir, "root.crt"), ingressCa, { mode: 0o600 });
  const readbackKeyFile = join(dirs.secrets, "readback.key");
  await writeFile(readbackKeyFile, randomBytes(32), { mode: 0o600 });
  const publisherKeyFile = join(dirs.secrets, "publisher.key");
  await writeFile(publisherKeyFile, "0x" + "5".padStart(64, "0") + "\n", {
    mode: 0o600,
  });
  await writeFile(join(dirs.plan, "probe-plan.json"), "{}\n", { mode: 0o600 });
  const caddyStubPath = join(dirs.secrets, "caddy-stub.mjs");
  const caddyProxyScript = `#!${process.execPath}
import { readFileSync } from "node:fs";
import { createServer, request as httpsReq } from "node:https";
const key = readFileSync(${JSON.stringify(ingressTls.keyFile)});
const cert = readFileSync(${JSON.stringify(ingressTls.certificateFile)});
const ca = readFileSync(${JSON.stringify(tls.certificateFile)});
const server = createServer({ key, cert }, (req, res) => {
  if (req.headers.host !== ${JSON.stringify(originHost)}) {
    res.writeHead(421).end("wrong host");
    return;
  }
  const headers = { ...req.headers, host: ${JSON.stringify(originHost)} };
  const forward = httpsReq(
    {
      hostname: "127.0.0.1",
      port: ${upstreamPort},
      servername: ${JSON.stringify(upstreamServerName)},
      ca,
      method: req.method,
      path: req.url,
      headers,
      timeout: 15000,
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  forward.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end("upstream error");
  });
  req.pipe(forward);
});
server.listen(${ingressHttpsPort}, "127.0.0.1");
const stop = () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;
  await writeFile(caddyStubPath, caddyProxyScript, { mode: 0o700 });

  // Write key agent private signing key and 32-byte HMAC auth key.
  const signingKeyFile = join(dirs.keyAgent, "issuer.pkcs8");
  await writeFile(signingKeyFile, signingKey, { mode: 0o600 });
  const keyAuthBytes = randomBytes(32);
  const keyAuthenticationFile = join(dirs.secrets, "key-auth.bin");
  await writeFile(keyAuthenticationFile, keyAuthBytes, { mode: 0o600 });

  // Prepare & register community on-chain (real Anvil + CommunityDirectoryV3).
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
  const configurationPin = await preparePin(
    configurationBytes,
    "application/json",
  );
  hosted.pins.set(configurationPin.uri, configurationBytes);
  input.body.config = input.config;
  input.body.uri = configurationPin.uri;
  const prepared = await hosted.prepare(input);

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
  const regReceipt = await hosted.client.getTransactionReceipt({
    hash: registrationTxHash,
  });

  const deployment = {
    schema: "pirate.community-deployment/2" as const,
    origin,
    name: input.config.app.label,
    planId: hashText("linux-web2-upgrade-plan").slice(2),
    postingPeriod: "linux-web2-upgrade-period",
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
    now: () => BigInt(Math.floor(Date.now() / 1000)),
    maxSafeBlockAgeSeconds: 600n,
    deployment: directoryDeployment,
    registrar: hosted.policy.registrar,
    registrarRevision: BigInt(hosted.policy.registrarRevision),
  };

  // Build real gen-1 and gen-2 immutable release trees (either identical schema
  // overlays or bounded b427d02b -> privateDance 0022+0023 append-only migration).
  const gen1ReleaseSha256 = hash("release-tree:" + GEN1_SOURCE_HEAD);
  const gen2ReleaseSha256 = hash("release-tree:" + GEN2_SOURCE_HEAD);
  const gen1MigrationPlan = await loadMigrationAndSchemaPlan(
    gen1ReleaseSha256,
    appendPrivateDance ? { overlayCommit: GEN1_SOURCE_HEAD } : {},
  );
  const gen2MigrationPlan = await loadMigrationAndSchemaPlan(
    gen2ReleaseSha256,
    appendPrivateDance ? { privateDance: true } : {},
  );
  const gen1ImageId = "sha256:" + hash("image:gen1");
  const gen2ImageId = "sha256:" + hash("image:gen2");

  const gen1Bootstrap = await createImmutableReleaseTree(
    dirs.gen1Release,
    GEN1_SOURCE_HEAD,
    "1".repeat(40),
    gen1ImageId,
    gen1MigrationPlan,
    "gen1",
    trust,
    signingKey,
  );
  const gen2Bootstrap = await createImmutableReleaseTree(
    dirs.gen2Release,
    GEN2_SOURCE_HEAD,
    "2".repeat(40),
    gen2ImageId,
    gen2MigrationPlan,
    "gen2",
    trust,
    signingKey,
  );

  // Persist signed gen-2 bootstrap file for the managed key agent's admission.
  const gen2BootstrapFile = join(dirs.secrets, "gen2-bootstrap.json");
  await writeFile(
    gen2BootstrapFile,
    JSON.stringify(gen2Bootstrap, null, 2) + "\n",
    { mode: 0o600 },
  );

  // Set up real Docker stub backed by disposable-web2-container.ts.
  const daemonId = "DAEMON-UPGRADE-DISPOSABLE-01";
  const networkId = hash("network:" + installationId);
  const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
  const hostFingerprint = canonicalDigest({
    machineId,
    daemonId,
    installationId,
    stateRoot: root,
  });
  const containerLogFile = join(root, "container.log");
  await writeFile(containerLogFile, "", { mode: 0o600 });

  const stateRoots = {
    configuration: dirs.plan,
    database: dirs.database,
    objects: dirs.objects,
    jobs: dirs.jobs,
    scheduler: dirs.scheduler,
    readiness: dirs.readiness,
  };
  const gen1ContainerSpec = makeContainerSpec(
    installationId,
    dirs.gen1Release,
    gen1ImageId,
    dirs.plan,
    networkId,
    stateRoots,
    dirs.runtime,
    "pirate-web2-gen1",
    upstreamPort,
  );
  const gen2ContainerSpec = makeContainerSpec(
    installationId,
    dirs.gen2Release,
    gen2ImageId,
    dirs.plan,
    networkId,
    stateRoots,
    dirs.runtime,
    "pirate-web2-gen2",
    upstreamPort,
  );

  const gen1ContainerId = hash("initial-gen1-container:" + installationId);
  const docker = await createUpgradeDockerStub(root, {
    daemonId,
    networkId,
    containerScript: DISPOSABLE_CONTAINER_SCRIPT,
    logFile: containerLogFile,
    availableImages: [gen1ImageId, gen2ImageId],
    containers: [
      {
        Id: gen1ContainerId,
        Name: "/" + gen1ContainerSpec.name,
        Image: gen1ImageId,
        Config: {
          Image: gen1ImageId,
          Entrypoint: [gen1ContainerSpec.argv[0]!],
          Cmd: gen1ContainerSpec.argv.slice(1),
          User: gen1ContainerSpec.user,
          Hostname: gen1ContainerSpec.name,
          Labels: {
            "io.pirate.installation": installationId,
            "io.pirate.resource": gen1ContainerSpec.key,
          },
        },
        HostConfig: {
          Privileged: false,
          ReadonlyRootfs: true,
          PidMode: "",
          RestartPolicy: { Name: "no" },
          CapDrop: ["ALL"],
        },
        Mounts: gen1ContainerSpec.mounts.map((m) => ({
          Source: m.source,
          Destination: m.target,
          RW: !m.readOnly,
        })),
        State: {
          Status: "created",
          Running: false,
          Paused: false,
          Restarting: false,
          Dead: false,
          Pid: 0,
          ExitCode: 0,
          StartedAt: "",
        },
      },
    ],
    counts: { create: 0, start: 0, stop: 0, rm: 0 },
    injectLostReply: null,
    injectStartFailure: false,
  });

  await writeFile(
    join(dirs.resources, evidenceId(gen1ContainerSpec.key) + ".json"),
    JSON.stringify({
      id: gen1ContainerId,
      key: gen1ContainerSpec.key,
    }) + "\n",
    { mode: 0o600 },
  );

  const dockerSocket = join(root, "docker.sock");
  const dummySocketServer = createNetServer();
  dummySocketServer.listen(dockerSocket);
  await once(dummySocketServer, "listening");
  await chmod(dockerSocket, 0o600);

  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin,
    upstream: `https://127.0.0.1:${upstreamPort}`,
    upstreamServerName,
    upstreamCaFile: tls.certificateFile,
    upstreamCaSha256: tls.caSha256,
    executable: caddyStubPath,
    executableSha256: hash(await readFile(caddyStubPath)),
    configurationFile: join(dirs.ingressConfig, "Caddyfile"),
    dataDirectory: dirs.ingressData,
    httpPort: ingressHttpPort,
    httpsPort: ingressHttpsPort,
    tls: { kind: "local-fixture-ca" },
  };

  const makeTarget = (container: InstalledContainer): InstalledTarget => ({
    installationId,
    daemonId,
    docker: docker.docker,
    dockerSha256: docker.dockerSha256,
    socket: dockerSocket,
    dockerConfig: dirs.dockerConfig,
    stateRoot: root,
    maintenanceDirectory: dirs.maintenance,
    resourceDirectory: dirs.resources,
    outputDirectory: dirs.output,
    cwd: root,
    environment: { HOME: process.env.HOME },
    hostWriters: [],
    allowedReadOnlyRoots: [dirs.plan],
    allowedWritableRoots: [dirs.state, dirs.runtime],
    containers: [container],
  });

  const makeBaseGraph = (
    releaseRoot: string,
    extraBindings: NativeGraph["applicationBindings"] = [],
  ): Omit<NativeGraph, "directoryRuntimeBinding"> => ({
    installationId,
    durableScope,
    releaseRoot,
    schemaPath: join(releaseRoot, "workerd.capnp"),
    stateRoots,
    socket: join(dirs.runtime, "control.sock"),
    applicationBindings: [
      {
        name: "APPLICATION_PROFILE_HASH",
        text: hashText("upgrade-app-profile"),
      },
      {
        name: "RECOGNITION_PROFILE_JSON",
        text: JSON.stringify(recognitionProfile),
      },
      ...extraBindings,
    ],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: { scope: durableScope },
    maintenanceConfiguration: { scope: durableScope },
    allowedOrigins: [origin, hosted.proxyUrl],
    secretBindings: [
      { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile },
    ],
    listenAddress: `127.0.0.1:${upstreamPort}`,
    tls: { keyFile: tls.keyFile, certificateFile: tls.certificateFile },
    migrationPlanFile: join(releaseRoot, "migration-plan.json"),
    probePlanFile: join(dirs.plan, "probe-plan.json"),
    readbackKeyFile,
  });

  const gen1Target = makeTarget(gen1ContainerSpec);
  const gen2Target = makeTarget(gen2ContainerSpec);
  const nowMs = Date.now();
  const currentAdmissionFile = join(dirs.admission, "web2-host-admission.json");
  const activationFile = join(dirs.admission, "web2-publishing-activation.json");

  const priorPolicyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId,
    generation: 1,
    issuedAt: nowMs - 120_000,
    expiresAt: nowMs + 86_400_000,
    origin,
    hostFingerprint,
    bootstrapArtifactDigest: gen1Bootstrap.body.artifactDigest,
    bootstrapSourceDigest: gen1Bootstrap.body.sourceDigest,
    bindingDirectory: dirs.plan,
    currentAdmissionFile,
    nativeRuntimeDirectory: dirs.runtime,
    publisherCustody: {
      keyReference: "publisher-signing-key",
      generation: 1,
      publisher: input.config.publisher,
    },
    target: gen1Target,
    ingress,
    graph: makeBaseGraph(dirs.gen1Release, []),
  };
  const successorPolicyBody: Web2RuntimeBindingPolicy = {
    ...priorPolicyBody,
    generation: 2,
    bootstrapArtifactDigest: gen2Bootstrap.body.artifactDigest,
    bootstrapSourceDigest: gen2Bootstrap.body.sourceDigest,
    target: gen2Target,
    graph: makeBaseGraph(dirs.gen2Release, [
      {
        name: "COMMUNITY_MIRRORS_JSON",
        text: JSON.stringify([QUALIFIED_MIRROR_CID]),
      },
    ]),
  };
  const priorPolicy = signRecord(priorPolicyBody, trust, signingKey);
  const successorPolicy = signRecord(successorPolicyBody, trust, signingKey);

  // Create immutable GEN-1 original plan, publishing activation, and launch files on disk.
  const gen1Evidence = await authenticateWeb2Enrollment(chain, draft);
  const gen1TargetDigest = web2TargetDigest(gen1Target, ingress, dirs.runtime);
  const gen2TargetDigest = web2TargetDigest(gen2Target, ingress, dirs.runtime);

  const gen1OriginalPlanBody: Web2InstallPlan = {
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
  const signedOriginalPlan = signRecord(
    gen1OriginalPlanBody,
    trust,
    signingKey,
  );
  await writeFile(
    join(dirs.plan, "web2-original.json"),
    JSON.stringify(signedOriginalPlan, null, 2) + "\n",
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
    selection: {
      ...selBody,
      selectionDigest: hashJson(selBody) as `0x${string}`,
    },
    authorization: {
      authorization: authBody,
      signature: await hosted.accounts.controller.signTypedData(
        ownerAuthorizationTypedData(authBody, input.config),
      ),
    },
    custodyBindingDigest: hashText("upgrade-fixture-custody") as `0x${string}`,
  };
  const activationBody = web2PublishingActivationBodyFor({
    plan: gen1OriginalPlanBody,
    attachment: { ...attBody, digest: hashJson(attBody) as `0x${string}` },
    managedProfileHash: hashText(
      "upgrade-fixture-managed-profile",
    ) as `0x${string}`,
    managedProfileGeneration: 1,
  });
  const signedActivation = signRecord(activationBody, trust, signingKey);
  await writeFile(activationFile, canonical(signedActivation) + "\n", {
    mode: 0o600,
  });

  // Write GEN-1 host admission & launch config.
  const gen1AdmissionBody: Web2HostAdmission = {
    schema: "pirate.linux-web2-host-admission/1",
    installationId,
    directoryInstallationId: draft.enrollment.installationId,
    communityId: draft.enrollment.communityId,
    generation: 1,
    issuedAt: nowMs - 60_000,
    expiresAt: nowMs + 86_400_000,
    hostFingerprint,
    releaseArtifactDigest: gen1Bootstrap.body.artifactDigest,
    targetDigest: gen1TargetDigest,
    draftDigest: canonicalDigest(draft),
    revokedPlanIds: [],
  };
  const signedGen1Admission = signRecord(gen1AdmissionBody, trust, signingKey);
  await writeFile(
    currentAdmissionFile,
    JSON.stringify(signedGen1Admission, null, 2) + "\n",
    { mode: 0o600 },
  );

  const gen1Graph: NativeGraph = {
    ...structuredClone(priorPolicyBody.graph),
    directoryRuntimeBinding: JSON.stringify(deployment),
    applicationBindings: [
      ...structuredClone(priorPolicyBody.graph.applicationBindings),
      { name: "COMMUNITY_NAME", text: draft.name },
      { name: "PLAN_ID", text: draft.deployment.planId },
      { name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: activationFile },
    ],
  };
  const gen1FullReleaseBody: FullRelease = {
    ...structuredClone(gen1Bootstrap.body),
    schema: "pirate.complete-linux-web2-release/1",
    graph: gen1Graph,
    requiredRoles: gen1Graph.requiredRoles,
  };
  const signedGen1Release = signRecord(gen1FullReleaseBody, trust, signingKey);
  const signedGen1AppRelease = signRecord(
    web2ApplicationReleaseBody(gen1FullReleaseBody),
    trust,
    signingKey,
  );
  const gen1Launch: Web2LaunchConfiguration = {
    schema: "pirate.linux-web2-launch/1",
    release: signedGen1Release,
    applicationRelease: signedGen1AppRelease,
    trust,
    currentAdmissionFile,
    minimumGeneration: 1,
    privateRuntimeDirectory: dirs.runtime,
    maintenanceDirectory: dirs.maintenance,
  };
  await writeFile(
    join(dirs.plan, "web2-launch.json"),
    JSON.stringify(gen1Launch, null, 2) + "\n",
    { mode: 0o600 },
  );

  const gen1OriginalNative: Web2NativeOriginal = {
    schema: "pirate.web2-native-application-original/1",
    record: signedOriginalPlan,
    release: signedGen1AppRelease,
    trust,
    durableScope,
  };

  // Start the REAL gen-1 container OS process via fake-docker-upgrade!
  // On boot it initializes persisted D1 via maintenance.bootstrap.mjs and opens TLS HTTPS.
  await execFileAsync(docker.docker, ["container", "start", gen1ContainerId]);
  await waitForUpstreamReady(
    upstreamPort,
    upstreamCa,
    upstreamServerName,
    originHost,
  );

  // 1) Authenticate over REAL HTTPS against gen-1 to create an account + session cookie + owner profile!
  const ownerAccount = hosted.accounts.controller;
  const challengeRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/auth/challenge",
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ address: ownerAccount.address }),
  });
  assert.equal(challengeRes.status, 200, challengeRes.body.toString("utf8"));
  const challenge = JSON.parse(challengeRes.body.toString("utf8")) as {
    id: string;
    message: string;
  };
  const loginSig = await ownerAccount.signMessage({
    message: challenge.message,
  });
  const verifyRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/auth/verify",
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ id: challenge.id, signature: loginSig }),
  });
  assert.equal(verifyRes.status, 200, verifyRes.body.toString("utf8"));
  const sessionCookie = extractCookieHeader(verifyRes.headers);

  const gen1SessionRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/session",
    headers: { cookie: sessionCookie },
  });
  assert.equal(gen1SessionRes.status, 200);
  const gen1Session = JSON.parse(gen1SessionRes.body.toString("utf8")) as {
    authenticated: boolean;
    authorId: Hex;
    mossAddress: string;
    publisher: boolean;
    csrf: string;
  };
  assert.equal(gen1Session.authenticated, true);

  const profilePut = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/profile/owner",
    method: "PUT",
    headers: {
      origin,
      cookie: sessionCookie,
      "x-csrf-token": gen1Session.csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      mutationId: "33333333-3333-4333-8333-333333333333",
      expectedRevision: 0,
      displayName: "Harbor Steward",
      bio: "Preserved profile across offline Linux upgrade",
      avatarRef: null,
      coverRef: null,
    }),
  });
  assert.equal(profilePut.status, 200, profilePut.body.toString("utf8"));
  const gen1OwnerRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/profile/owner",
    headers: { cookie: sessionCookie },
  });
  assert.equal(gen1OwnerRes.status, 200);
  const gen1Profile = JSON.parse(gen1OwnerRes.body.toString("utf8")) as {
    accountId: string;
    profile: { authorId: string; displayName: string; bio: string };
  };

  // 2) Publish a real pirate.community-post/4 song on-chain + pin audio/lyrics/manifest,
  //    then cleanly stop gen-1 briefly to commit the D1 publication obligations & R2 audio
  //    into the persisted stateRoots and restart gen-1 so gen-1 is live & populated!
  const audioBytes = new Uint8Array(4096);
  for (let i = 0; i < audioBytes.length; i++)
    audioBytes[i] = (i * 31 + 17) & 0xff;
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
    authorId: gen1Session.authorId,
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
  const postManifestPin = await preparePin(
    postManifestBytes,
    "application/json",
  );
  hosted.pins.set(postManifestPin.uri, postManifestBytes);

  if (seedPost) {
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
          gen1Session.authorId,
          0,
          postManifestPin.sha256,
          postManifestPin.uri,
        ],
      }),
    });
    await hosted.mine();
    const publishReceipt = await hosted.client.getTransactionReceipt({
      hash: publishTxHash,
    });
    assert.equal(publishReceipt.status, "success");

    // Stop gen-1 cleanly, persist the published song obligations & R2 audio, and restart gen-1.
    await execFileAsync(docker.docker, [
      "container",
      "stop",
      "--time",
      "30",
      gen1ContainerId,
    ]);
    const seedMf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('seed'); } }",
      compatibilityDate: "2026-08-06",
      d1Databases: { DB: `database-${durableScope}` },
      r2Buckets: { MEDIA: `objects-${durableScope}` },
      d1Persist: dirs.database,
      r2Persist: dirs.objects,
    });
    try {
      const db = await seedMf.getD1Database("DB");
      const media = (await seedMf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
      const submissionId = "11111111-1111-4111-8111-111111111111";
      const jobId = "22222222-2222-4222-8222-222222222222";
      const nowSec = hosted.state.clock;
      await media.put(`submissions/${submissionId}/audio.mp3`, audioBytes, {
        httpMetadata: { contentType: "audio/mpeg" },
      });
      await db.batch([
        db
          .prepare(
            `INSERT INTO media_submissions(
              submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
              metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
              object_key,upload_state,object_etag,created_at,sealed_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .bind(
            submissionId,
            gen1Profile.accountId,
            gen1Session.authorId,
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
        db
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
        db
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
        db
          .prepare(
            "UPDATE publication_jobs SET phase='published', updated_at=? WHERE job_id=?",
          )
          .bind(nowSec, jobId),
      ]);
    } finally {
      await seedMf.dispose();
    }

    // Restart gen-1 and reset Docker counters to 0 so test assertions measure upgrade mutations cleanly!
    await execFileAsync(docker.docker, ["container", "start", gen1ContainerId]);
    await waitForUpstreamReady(
      upstreamPort,
      upstreamCa,
      upstreamServerName,
      originHost,
    );
  }
  const resetState = await docker.readState();
  resetState.counts = { create: 0, start: 0, stop: 0, rm: 0 };
  await docker.writeState(resetState);

  // Start the REAL installed managed key agent over Unix socket with generation-2 admissions!
  const selfProc = await processIdentity(process.pid);
  assert(selfProc);
  const keyLease = await acquireOperation(
    dirs.keyLease,
    "managed-key-server-lease",
    installationId,
    { kind: "managed-key-server" },
    selfProc.pidNamespace,
  );
  const keySocket = join(dirs.keyAgent, "key-agent.sock");
  const gen2Admissions: Web2SigningAdmission[] = [
    {
      purpose: "full-release",
      generation: 2,
      bootstrapFile: gen2BootstrapFile,
      durableScope,
    },
    {
      purpose: "application-release",
      generation: 2,
      bootstrapFile: gen2BootstrapFile,
      durableScope,
    },
    {
      purpose: "host-admission",
      generation: 2,
      hostFingerprint,
      releaseArtifactDigest: gen2Bootstrap.body.artifactDigest,
      targetDigest: gen2TargetDigest,
    },
    {
      purpose: "install-plan",
      generation: 2,
      durableScope,
      hostFingerprint,
      releaseArtifactDigest: gen2Bootstrap.body.artifactDigest,
      releaseSourceDigest: gen2Bootstrap.body.sourceDigest,
      targetDigest: gen2TargetDigest,
      registeredPlan: {
        currentAdmissionFile: join(dirs.plan, "web2-upgrade-admission.json"),
        boundRuntimeFile: join(dirs.plan, "web2-upgrade-bound-runtime.json"),
        registrationAuthority: gen1OriginalPlanBody.registrationAuthority,
      },
    },
  ];
  const speechKeyPath = join(dirs.secrets, "speech-vault-v1.key");
  await writeFile(speechKeyPath, randomBytes(32), { mode: 0o400 });
  const keyServer = await startManagedKeyAgent({
    directory: dirs.keyAgent,
    socket: keySocket,
    installationId,
    authenticationKey: keyAuthBytes,
    lease: keyLease,
    keys: [
      { ref: "speech-vault-v1", generation: 1, path: speechKeyPath, bytes: 32 },
    ],
    signingKeyFile,
    trust,
    permittedProfileDigests: new Set<string>(),
    web2Signing: {
      directory: dirs.web2Signing,
      admissions: gen2Admissions,
    },
    capturedRoots: [dirs.plan, dirs.database, dirs.objects],
  });

  // Helper to build a controller-signed installation plan commitment.
  const signControllerApproval = async (
    generation: number,
    releaseArtifactDigest: Hex,
    releaseSourceDigest: Hex,
    targetDigestForPlan: string,
    signer = hosted.accounts.controller,
  ): Promise<Web2InstallationPlanCommitment> => {
    const unsigned = unsignedInstallationPlanCommitment({
      enrollmentId: draft.enrollment.enrollmentId,
      installationId: draft.enrollment.installationId,
      communityId: draft.enrollment.communityId,
      generation,
      planId: gen1OriginalPlanBody.planId,
      durableScope,
      releaseArtifactDigest,
      releaseSourceDigest,
      targetDigest: targetDigestForPlan,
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

  const gen2Approval = await signControllerApproval(
    2,
    gen2Bootstrap.body.artifactDigest as Hex,
    gen2Bootstrap.body.sourceDigest as Hex,
    gen2TargetDigest,
  );

  const policyDoc = policyDocument(hosted.policy);

  const cliConfigPath = join(root, "upgrade-operation.json");
  const writeCliConfig = async (
    overrides: Partial<Web2UpgradeOperationConfiguration> = {},
    targetPath = cliConfigPath,
  ) => {
    const cfg: Web2UpgradeOperationConfiguration = {
      schema: "pirate.linux-web2-upgrade-operation/1",
      installationId,
      controlDirectory: dirs.control,
      trust,
      priorPolicy,
      successorBootstrap: gen2Bootstrap,
      successorPolicy,
      controllerApproval: gen2Approval,
      keyAuthenticationFile,
      keyAgent: {
        socket: keySocket,
        web2SigningDirectory: dirs.web2Signing,
      },
      rpcTransportUrl: hosted.proxyUrl,
      policy: policyDoc,
      readback: seedPost
        ? { expectedPostId: postId, timeoutMs: 25_000 }
        : { timeoutMs: 25_000 },
      ...(!Object.hasOwn(overrides, "serviceConfigurationFile") &&
      !Object.hasOwn(overrides, "allowHeadlessWithoutServiceBoot")
        ? { allowHeadlessWithoutServiceBoot: true }
        : {}),
      ...overrides,
    };
    if (cfg.serviceConfigurationFile === undefined) {
      delete cfg.serviceConfigurationFile;
    }
    if (cfg.allowHeadlessWithoutServiceBoot === undefined) {
      delete cfg.allowHeadlessWithoutServiceBoot;
    }
    await writeFile(targetPath, JSON.stringify(cfg, null, 2) + "\n", {
      mode: 0o600,
    });
    return targetPath;
  };
  await writeCliConfig();

  t.after(async () => {
    await docker.stopAllProcesses();
    await keyServer.close().catch(() => {});
    await new Promise<void>((resolve) =>
      dummySocketServer.close(() => resolve()),
    );
    await hosted.close();
    await restoreWritable(dirs.gen1Release);
    await restoreWritable(dirs.gen2Release);
    await rm(root, { recursive: true, force: true });
  });

  return {
    root,
    dirs,
    hosted,
    trust,
    signingKey,
    installationId,
    durableScope,
    origin,
    originHost,
    upstreamPort,
    upstreamServerName,
    upstreamCa,
    ingressCa,
    chain,
    docker,
    keyServer,
    ingress,
    gen1ContainerId,
    priorPolicy,
    successorPolicy,
    gen1Bootstrap,
    gen2Bootstrap,
    gen1FullReleaseBody,
    signedGen1Release,
    signedGen1AppRelease,
    signedGen1Admission,
    gen1MigrationPlan,
    gen2MigrationPlan,
    gen1OriginalNative,
    gen1OriginalPlanBody,
    signedOriginalPlan,
    gen1TargetDigest,
    gen2TargetDigest,
    gen2Approval,
    signControllerApproval,
    cliConfigPath,
    writeCliConfig,
    postId,
    audioBytes,
    audioPin,
    publisherWallet,
    ownerWallet,
    keySocket,
    keyAuthenticationFile,
    policyDoc,
    deployment,
    ingressTlsCertFile: ingressTls.certificateFile,
    sessionCookie,
    gen1Session,
    gen1Profile,
    activationFile,
    containerLogFile,
    input,
    ownerGrant,
    grantScope: selBody.scope,
    speechKeyPath,
  };
}

test("installed operator CLI executes state-preserving upgrade on disposable HTTPS installation, survives cold restart, and replays idempotently", async (t) => {
  const f = await createDisposableInstallationFixture(t);

  // Confirm gen-1 serves populated state with empty mirrors before upgrade.
  const preClientRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/.well-known/pirate-client.json",
  });
  assert.equal(preClientRes.status, 200);
  assert.deepEqual(
    (JSON.parse(preClientRes.body.toString("utf8")) as { mirrors: string[] })
      .mirrors,
    [],
  );

  const originalBefore = await readFile(
    join(f.dirs.plan, "web2-original.json"),
    "utf8",
  );
  const activationBefore = await readFile(f.activationFile, "utf8");

  // Invoke the REAL supported installed operator CLI as an external process!
  const firstRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(
    firstRun.exitCode,
    0,
    `CLI upgrade failed: stderr=${firstRun.stderr} containerLog=${await readFile(f.containerLogFile, "utf8")}`,
  );
  const outcome = JSON.parse(
    firstRun.stdout.trim(),
  ) as Web2StatePreservingUpgradeOutcome;
  assert.equal(outcome.installationId, f.installationId);
  assert.equal(outcome.previousGeneration, 1);
  assert.equal(outcome.generation, 2);
  assert.equal(outcome.originalDigest, nativeDigest(f.gen1OriginalNative));
  assert.equal(
    outcome.previousReleaseSha256,
    f.gen1MigrationPlan.releaseSha256,
  );
  assert.equal(outcome.releaseSha256, f.gen2MigrationPlan.releaseSha256);

  // Foreground control lease MUST be released cleanly after CLI finishes.
  await assert.rejects(
    () => lstat(join(f.dirs.control, "active-web2-service.json")),
    /ENOENT/,
  );

  // Immutable GEN-1 original and publishing activation MUST be untouched byte-for-byte.
  assert.equal(
    await readFile(join(f.dirs.plan, "web2-original.json"), "utf8"),
    originalBefore,
  );
  assert.equal(await readFile(f.activationFile, "utf8"), activationBefore);

  // Durable completion receipt, committed upgrade, and updated launch config exist;
  // transient journal and staging files are removed.
  const completedReceipt = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
    join(f.dirs.plan, "web2-upgrade-completed.json"),
  );
  assert.equal(completedReceipt.upgradeDigest, outcome.upgradeDigest);
  assert.equal(completedReceipt.generation, 2);
  for (const gone of [
    "web2-upgrade-journal.json",
    "web2-upgrade-staged.json",
    "web2-upgrade-bound-runtime.json",
    "web2-upgrade-admission.json",
  ]) {
    await assert.rejects(() => lstat(join(f.dirs.plan, gone)), /ENOENT/);
  }
  const updatedLaunch = await readPrivateJSON<Web2LaunchConfiguration>(
    join(f.dirs.plan, "web2-launch.json"),
  );
  assert.equal(updatedLaunch.minimumGeneration, 2);
  assert.equal(updatedLaunch.upgradeDigest, outcome.upgradeDigest);

  const dockerAfterUpgrade = await f.docker.readState();
  assert.deepEqual(dockerAfterUpgrade.counts, {
    create: 1,
    start: 1,
    stop: 1,
    rm: 1,
  });
  assert.equal(dockerAfterUpgrade.containers.length, 1);
  const gen2Container = dockerAfterUpgrade.containers[0]!;
  assert.equal(gen2Container.Name, "/pirate-web2-gen2");
  assert.equal(gen2Container.State.Running, true);
  const firstGen2Pid = gen2Container.State.Pid;
  assert(firstGen2Pid > 0);

  // Retry AFTER clean completion via the operator CLI: MUST return the exact same
  // verified outcome with ZERO container mutations!
  const replayRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(replayRun.exitCode, 0, replayRun.stderr);
  assert.deepEqual(
    JSON.parse(replayRun.stdout.trim()) as Web2StatePreservingUpgradeOutcome,
    outcome,
  );
  const dockerAfterReplay = await f.docker.readState();
  assert.deepEqual(dockerAfterReplay.counts, dockerAfterUpgrade.counts);

  // Perform a REAL COLD RESTART of the gen-2 container OS process!
  await execFileAsync(f.docker.docker, [
    "container",
    "stop",
    "--time",
    "30",
    gen2Container.Id,
  ]);
  await assert.rejects(() =>
    httpsCall({
      port: f.upstreamPort,
      ca: f.upstreamCa,
      serverName: f.upstreamServerName,
      host: f.originHost,
      path: "/.well-known/pirate-client.json",
    }),
  );
  await execFileAsync(f.docker.docker, [
    "container",
    "start",
    gen2Container.Id,
  ]);
  await waitForUpstreamReady(
    f.upstreamPort,
    f.upstreamCa,
    f.upstreamServerName,
    f.originHost,
  );
  const dockerAfterRestart = await f.docker.readState();
  const restartedPid = dockerAfterRestart.containers[0]!.State.Pid;
  assert(restartedPid > 0 && restartedPid !== firstGen2Pid);

  // Verify ALL required public and private reads over REAL HTTPS after cold restart!
  const externalOrigin = "https://jazleeuw.eth.limo";

  const clientRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/.well-known/pirate-client.json",
    headers: { origin: externalOrigin },
  });
  assert.equal(clientRes.status, 200);
  assert.equal(clientRes.headers["access-control-allow-origin"], "*");
  assert.equal(
    clientRes.headers["access-control-allow-credentials"],
    undefined,
  );
  const clientBody = JSON.parse(clientRes.body.toString("utf8")) as {
    canonicalOrigin: string;
    communityId: string;
    mirrors: string[];
  };
  assert.equal(clientBody.canonicalOrigin, f.origin);
  assert.equal(clientBody.communityId, f.input.config.communityId);
  assert.deepEqual(clientBody.mirrors, [QUALIFIED_MIRROR_CID]);

  const communityRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/public/community",
    headers: { origin: externalOrigin },
  });
  assert.equal(communityRes.status, 200);
  assert.equal(communityRes.headers["access-control-allow-origin"], "*");

  const feedRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/feed",
    headers: { origin: externalOrigin },
  });
  assert.equal(feedRes.status, 200);
  assert.equal(feedRes.headers["access-control-allow-origin"], "*");
  const feedBody = JSON.parse(feedRes.body.toString("utf8")) as {
    posts: Array<{ manifest: { postId: string; title: string } }>;
  };
  assert.equal(feedBody.posts.length, 1);
  assert.equal(feedBody.posts[0]!.manifest.postId, f.postId);

  const authorsRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: `/api/public/authors?ids=${f.gen1Session.authorId}`,
    headers: { origin: externalOrigin },
  });
  assert.equal(authorsRes.status, 200);
  assert.equal(authorsRes.headers["access-control-allow-origin"], "*");
  const authorsBody = JSON.parse(authorsRes.body.toString("utf8")) as {
    profiles: Array<{ displayName: string; bio: string }>;
  };
  assert.equal(authorsBody.profiles[0]?.displayName, "Harbor Steward");
  assert.equal(
    authorsBody.profiles[0]?.bio,
    "Preserved profile across offline Linux upgrade",
  );

  const proofRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: `/api/public/posts/${f.postId}/proof`,
    headers: { origin: externalOrigin },
  });
  assert.equal(proofRes.status, 200);
  assert.equal(proofRes.headers["access-control-allow-origin"], "*");

  // Cookie-free initial (0-1023) AND seek (1024-2047) HTTP 206 audio range reads!
  for (const [start, end] of [
    [0, 1023],
    [1024, 2047],
  ] as const) {
    const audioRes = await httpsCall({
      port: f.upstreamPort,
      ca: f.upstreamCa,
      serverName: f.upstreamServerName,
      host: f.originHost,
      path: `/api/public/posts/${f.postId}/audio`,
      headers: {
        origin: externalOrigin,
        range: `bytes=${start}-${end}`,
      },
    });
    assert.equal(audioRes.status, 206);
    assert.equal(audioRes.headers["access-control-allow-origin"], "*");
    assert.equal(
      audioRes.headers["access-control-allow-credentials"],
      undefined,
    );
    assert.deepEqual(
      new Uint8Array(audioRes.body),
      f.audioBytes.subarray(start, end + 1),
    );
  }

  // Private authenticated reads using the PRE-UPGRADE session cookie (NO CORS leak)!
  const sessionRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/session",
    headers: { cookie: f.sessionCookie, origin: externalOrigin },
  });
  assert.equal(sessionRes.status, 200);
  assert.equal(sessionRes.headers["access-control-allow-origin"], undefined);
  const sessionBody = JSON.parse(sessionRes.body.toString("utf8")) as {
    authenticated: boolean;
    authorId: string;
    mossAddress: string;
  };
  assert.equal(sessionBody.authenticated, true);
  assert.equal(sessionBody.authorId, f.gen1Session.authorId);
  assert.equal(sessionBody.mossAddress, f.gen1Session.mossAddress);

  const profileCrossOrigin = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/profile/owner",
    headers: { cookie: f.sessionCookie, origin: externalOrigin },
  });
  assert.equal(profileCrossOrigin.status, 403);
  assert.equal(
    profileCrossOrigin.headers["access-control-allow-origin"],
    undefined,
  );

  const profileRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/profile/owner",
    headers: { cookie: f.sessionCookie },
  });
  assert.equal(profileRes.status, 200);
  assert.equal(profileRes.headers["access-control-allow-origin"], undefined);
  const profileBody = JSON.parse(profileRes.body.toString("utf8")) as {
    accountId: string;
    profile: { authorId: string; displayName: string; bio: string };
  };
  assert.equal(profileBody.accountId, f.gen1Profile.accountId);
  assert.equal(profileBody.profile.displayName, "Harbor Steward");

  const capabilitiesRes = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/capabilities",
    headers: { cookie: f.sessionCookie, origin: externalOrigin },
  });
  assert.equal(capabilitiesRes.status, 200);
  assert.equal(
    capabilitiesRes.headers["access-control-allow-origin"],
    undefined,
  );
  const capabilitiesBody = JSON.parse(
    capabilitiesRes.body.toString("utf8"),
  ) as { publication: boolean; upload: boolean };
  assert.equal(capabilitiesBody.publication, true);
  assert.equal(capabilitiesBody.upload, true);
});

test("operator CLI reconciles interrupted upgrades, completion-tail file-write boundaries, and durable rollback across failures", async (t) => {
  const f = await createDisposableInstallationFixture(t);
  const journalPath = join(f.dirs.plan, "web2-upgrade-journal.json");
  const stagedPath = join(f.dirs.plan, "web2-upgrade-staged.json");
  const completedPath = join(f.dirs.plan, "web2-upgrade-completed.json");
  const ingressConfigPath = f.priorPolicy.body.ingress.configurationFile;
  const expectedSuccessorIngress = renderPublicIngress(
    f.successorPolicy.body.ingress,
  );
  const legacyGen1Ingress = expectedSuccessorIngress.replace(
    "  @compressible {\n    not path /api/public/posts/*/audio\n    not header Range *\n  }\n  handle {\n    encode @compressible zstd gzip\n",
    "  handle {\n",
  );
  assert.notEqual(legacyGen1Ingress, expectedSuccessorIngress);
  await writeFile(ingressConfigPath, legacyGen1Ingress, { mode: 0o600 });

  // --- Part A: Durable rollback across failed AND interrupted prior restart ---
  const st0 = await f.docker.readState();
  st0.injectLostReply = "stop";
  await f.docker.writeState(st0);

  const lostStopRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  await assertInjectedDockerFailureReached({
    label: "interrupted-lost-stop",
    result: lostStopRun,
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "stopping",
  });
  assert.equal((await f.docker.readState()).counts.stop, 1);

  // Inject a failed container start during rollback -> journal MUST stay on disk
  // in phase "rolling_back", and forward --action upgrade MUST be refused!
  const stFailRollback = await f.docker.readState();
  stFailRollback.injectStartFailure = true;
  await f.docker.writeState(stFailRollback);

  const failedRollback = await runOperatorCli(f.cliConfigPath, "rollback");
  await assertInjectedDockerFailureReached({
    label: "interrupted-rollback-start-failure",
    result: failedRollback,
    docker: f.docker,
    injectedField: "injectStartFailure",
    journalPath,
    expectedJournalPhase: "rolling_back",
  });

  const forwardDuringRollback = await runOperatorCli(
    f.cliConfigPath,
    "upgrade",
  );
  assert.notEqual(forwardDuringRollback.exitCode, 0);
  assert.match(
    forwardDuringRollback.stderr,
    /web2_upgrade_rollback_in_progress/,
  );

  // Inject a LOST start reply during rollback retry -> gen-1 actually starts,
  // reply is lost -> journal MUST STILL stay on disk in phase "rolling_back"!
  const stLostRollbackStart = await f.docker.readState();
  stLostRollbackStart.injectLostReply = "start";
  await f.docker.writeState(stLostRollbackStart);

  const interruptedRollback = await runOperatorCli(f.cliConfigPath, "rollback");
  await assertInjectedDockerFailureReached({
    label: "interrupted-rollback-lost-start",
    result: interruptedRollback,
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "rolling_back",
  });
  const startsAfterInterruptedRollback = (await f.docker.readState()).counts
    .start;

  // Retry --action rollback -> reconciles already-running gen-1 WITHOUT a duplicate
  // container start, confirms running, and ONLY THEN deletes journal & staged files!
  const completedRollback = await runOperatorCli(f.cliConfigPath, "rollback");
  assert.equal(completedRollback.exitCode, 0, completedRollback.stderr);
  assert.equal(
    (await f.docker.readState()).counts.start,
    startsAfterInterruptedRollback,
  );
  await assert.rejects(() => lstat(journalPath), /ENOENT/);
  await assert.rejects(() => lstat(stagedPath), /ENOENT/);
  await waitForUpstreamReady(
    f.upstreamPort,
    f.upstreamCa,
    f.upstreamServerName,
    f.originHost,
  );

  // --- Part B: Interrupted upgrade recovery across lost stop, rm, create, start ---
  const baseCounts = (await f.docker.readState()).counts;

  // 1b. No-effect refusal on stop leaves gen-1 running and journal in "stopping";
  //     retry then executes stop once cleanly!
  const sNoEffectStop = await f.docker.readState();
  sNoEffectStop.injectRefusalNoEffect = "stop";
  await f.docker.writeState(sNoEffectStop);
  assert.notEqual(
    (await runOperatorCli(f.cliConfigPath, "upgrade")).exitCode,
    0,
  );
  assert.equal((await f.docker.readState()).counts.stop, baseCounts.stop);
  assert.equal((await f.docker.readState()).containers[0]?.State.Running, true);

  // 2. Lost stop reply -> retry reclaims stale maintenance guard without duplicate stop.
  const s1 = await f.docker.readState();
  s1.injectLostReply = "stop";
  await f.docker.writeState(s1);
  assert.notEqual(
    (await runOperatorCli(f.cliConfigPath, "upgrade")).exitCode,
    0,
  );
  assert.equal(
    (await readPrivateJSON<Web2UpgradeJournal>(journalPath)).phase,
    "stopping",
  );
  assert.equal((await f.docker.readState()).counts.stop, baseCounts.stop + 1);

  // 2b. Rollback with a mismatched priorPolicyDigest MUST refuse (bound to journal!).
  const wrongPriorBody: Web2RuntimeBindingPolicy = {
    ...structuredClone(f.priorPolicy.body),
    issuedAt: f.priorPolicy.body.issuedAt + 1,
  };
  const wrongPriorCfg = join(f.root, "wrong-prior-rollback.json");
  await f.writeCliConfig(
    { priorPolicy: signRecord(wrongPriorBody, f.trust, f.signingKey) },
    wrongPriorCfg,
  );
  const wrongPriorRollback = await runOperatorCli(wrongPriorCfg, "rollback");
  assert.notEqual(wrongPriorRollback.exitCode, 0);
  assert.match(wrongPriorRollback.stderr, /web2_upgrade_journal_conflict/);

  // 3. No-effect create refusal then lost create reply -> test full pre-start rollback
  //    AFTER prior retirement, Stage 4 commit, AND unstarted gen-2 creation!
  //    Removes unstarted gen-2 (Status==="created"), restores backed-up gen-1 admission
  //    and launch config, recreates and starts gen-1, and verifies gen-1 serves HTTPS!
  const sCreateFail = await f.docker.readState();
  sCreateFail.injectRefusalNoEffect = "create";
  await f.docker.writeState(sCreateFail);
  await assertInjectedDockerFailureReached({
    label: "interrupted-create-refusal",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath,
    expectedJournalPhase: "creating",
  });
  assert.equal((await f.docker.readState()).containers.length, 0);
  // Now let create succeed with a lost reply so gen-2 exists in Status==="created" (never started!).
  const sCreateLostBeforeRollback = await f.docker.readState();
  sCreateLostBeforeRollback.injectLostReply = "create";
  await f.docker.writeState(sCreateLostBeforeRollback);
  await assertInjectedDockerFailureReached({
    label: "interrupted-create-lost-before-rollback",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "creating",
  });
  assert.equal((await f.docker.readState()).containers.length, 1);
  assert.equal((await f.docker.readState()).containers[0]!.State.Status, "created");
  // Confirm Stage 4 already overwrote launch config to generation 2 and promoted
  // ingress.Caddyfile to the successor render while preserving backups!
  assert.equal(
    (
      await readPrivateJSON<Web2LaunchConfiguration>(
        join(f.dirs.plan, "web2-launch.json"),
      )
    ).minimumGeneration,
    2,
  );
  assert.equal(
    await readFile(ingressConfigPath, "utf8"),
    expectedSuccessorIngress,
  );
  const postCommitRollback = await runOperatorCli(f.cliConfigPath, "rollback");
  assert.equal(postCommitRollback.exitCode, 0, postCommitRollback.stderr);
  await assert.rejects(() => lstat(journalPath), /ENOENT/);
  await assert.rejects(
    () => lstat(join(f.dirs.plan, "web2-upgrade-prior-ingress.caddyfile")),
    /ENOENT/,
  );
  assert.equal(
    await readFile(ingressConfigPath, "utf8"),
    legacyGen1Ingress,
    "post-commit rollback must restore prior ingress.Caddyfile byte-for-byte",
  );
  assert.equal(
    (
      await readPrivateJSON<Web2LaunchConfiguration>(
        join(f.dirs.plan, "web2-launch.json"),
      )
    ).minimumGeneration,
    1,
  );
  await waitForUpstreamReady(
    f.upstreamPort,
    f.upstreamCa,
    f.upstreamServerName,
    f.originHost,
  );

  // 4. Now drive a fresh upgrade through lost stop -> lost rm -> lost create -> lost start!
  const postRollbackCounts = (await f.docker.readState()).counts;
  const sStop2 = await f.docker.readState();
  sStop2.injectLostReply = "stop";
  await f.docker.writeState(sStop2);
  await assertInjectedDockerFailureReached({
    label: "interrupted-stop2-lost-reply",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "stopping",
  });
  assert.equal(
    (await f.docker.readState()).counts.stop,
    postRollbackCounts.stop + 1,
  );

  const sRm2 = await f.docker.readState();
  sRm2.injectLostReply = "rm";
  await f.docker.writeState(sRm2);
  await assertInjectedDockerFailureReached({
    label: "interrupted-rm2-lost-reply",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "retiring_prior",
  });
  assert.equal(
    (await f.docker.readState()).counts.stop,
    postRollbackCounts.stop + 1,
  );
  assert.equal(
    (await f.docker.readState()).counts.rm,
    postRollbackCounts.rm + 1,
  );

  const s3 = await f.docker.readState();
  s3.injectLostReply = "create";
  await f.docker.writeState(s3);
  await assertInjectedDockerFailureReached({
    label: "interrupted-create3-lost-reply",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "creating",
  });
  assert.equal(
    (await f.docker.readState()).counts.rm,
    postRollbackCounts.rm + 1,
  );
  assert.equal(
    (await f.docker.readState()).counts.create,
    postRollbackCounts.create + 1,
  );

  const s4 = await f.docker.readState();
  s4.injectLostReply = "start";
  await f.docker.writeState(s4);
  await assertInjectedDockerFailureReached({
    label: "interrupted-start4-lost-reply",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "starting",
  });
  assert.equal(
    (await f.docker.readState()).counts.create,
    postRollbackCounts.create + 1,
  );
  assert.equal(
    (await f.docker.readState()).counts.start,
    postRollbackCounts.start + 1,
  );

  // 4b. Rollback racing live initialization (immediately in phase "starting", even
  //     if web2-initialize-receipt.json has not been persisted yet!) MUST refuse!
  const initReceiptPath = join(f.dirs.readiness, "web2-initialize-receipt.json");
  await rm(initReceiptPath, { force: true });
  const rollbackRacingInit = await runOperatorCli(f.cliConfigPath, "rollback");
  assert.notEqual(rollbackRacingInit.exitCode, 0);
  assert.match(
    rollbackRacingInit.stderr,
    /web2_upgrade_rollback_past_start_boundary/,
  );

  // Wait for gen-2 to finish maintenance.bootstrap initialize (D1 transitioned!).
  await waitForUpstreamReady(
    f.upstreamPort,
    f.upstreamCa,
    f.upstreamServerName,
    f.originHost,
  );
  assert.equal(
    (await readPrivateJSON<{ upgradeDigest: string }>(initReceiptPath))
      .upgradeDigest.length,
    64,
  );

  // 4c. Simulate crash AFTER D1 committed and BEFORE web2-initialize-receipt.json
  //     was written: stop gen-2 AND remove web2-initialize-receipt.json while journal
  //     is in "starting". Absence of the receipt MUST NOT allow rollback to gen-1!
  const gen2IdBeforeCrash = (await f.docker.readState()).containers[0]!.Id;
  await execFileAsync(f.docker.docker, [
    "container",
    "stop",
    "--time",
    "30",
    gen2IdBeforeCrash,
  ]);
  await rm(initReceiptPath, { force: true });
  const rollbackMissingReceipt = await runOperatorCli(
    f.cliConfigPath,
    "rollback",
  );
  assert.notEqual(rollbackMissingReceipt.exitCode, 0);
  assert.match(
    rollbackMissingReceipt.stderr,
    /web2_upgrade_rollback_past_start_boundary/,
  );

  // 5. Forward retry in "starting" restarts gen-2 cleanly -> idempotent D1
  //    upgradeWeb2Schema succeeds -> writes web2-initialize-receipt.json -> passes!
  const countsBeforeRecoveryStart = (await f.docker.readState()).counts;
  const finalRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(finalRun.exitCode, 0, finalRun.stderr);
  const outcome = JSON.parse(
    finalRun.stdout.trim(),
  ) as Web2StatePreservingUpgradeOutcome;
  const countsAtCompletion = (await f.docker.readState()).counts;
  assert.deepEqual(countsAtCompletion, {
    create: countsBeforeRecoveryStart.create,
    start: countsBeforeRecoveryStart.start + 1,
    stop: countsBeforeRecoveryStart.stop,
    rm: countsBeforeRecoveryStart.rm,
  });
  assert.equal(
    (await readPrivateJSON<{ upgradeDigest: string }>(initReceiptPath))
      .upgradeDigest,
    outcome.upgradeDigest,
  );

  // --- Part C: Explicit file-write boundary tests on the completion tail (Probes B, C, D) ---
  const savedCompletedReceipt = await readFile(completedPath, "utf8");
  const parsedReceipt = JSON.parse(
    savedCompletedReceipt,
  ) as CompletedWeb2UpgradeReceipt;
  const syntheticCompletedJournal: Web2UpgradeJournal = {
    schema: "pirate.web2-state-preserving-upgrade-journal/1",
    installationId: parsedReceipt.installationId,
    durableScope: parsedReceipt.durableScope,
    originalPlanDigest: parsedReceipt.originalPlanDigest,
    originalNativeDigest: parsedReceipt.originalDigest,
    previousGeneration: parsedReceipt.previousGeneration,
    targetGeneration: parsedReceipt.generation,
    previousReleaseSha256: parsedReceipt.previousReleaseSha256,
    targetReleaseSha256: parsedReceipt.releaseSha256,
    priorPolicyDigest: parsedReceipt.priorPolicyDigest,
    successorPolicyDigest: parsedReceipt.successorPolicyDigest,
    successorBootstrapDigest: parsedReceipt.successorBootstrapDigest,
    controllerApprovalDigest: parsedReceipt.controllerApprovalDigest,
    targetDigest: parsedReceipt.targetDigest,
    predecessorBaseline: parsedReceipt.predecessorBaseline,
    phase: "completed",
    upgradeDigest: parsedReceipt.upgradeDigest,
  };

  // Probe B: Crash between rm(staged) and rm(journal) with journal.phase="completed" and no completedPath.
  // Must NOT re-sign, must NOT regress phase, must NOT leave maintenance-guard.json!
  await rm(completedPath);
  await writeFile(
    journalPath,
    JSON.stringify(syntheticCompletedJournal, null, 2) + "\n",
    { mode: 0o600 },
  );
  const boundary1Run = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(boundary1Run.exitCode, 0, boundary1Run.stderr);
  assert.deepEqual(
    JSON.parse(boundary1Run.stdout.trim()) as Web2StatePreservingUpgradeOutcome,
    outcome,
  );
  assert.equal(
    (await readPrivateJSON<CompletedWeb2UpgradeReceipt>(completedPath))
      .upgradeDigest,
    outcome.upgradeDigest,
  );
  await assert.rejects(() => lstat(journalPath), /ENOENT/);
  await assert.rejects(
    () => lstat(join(f.dirs.maintenance, "maintenance-guard.json")),
    /ENOENT/,
  );
  assert.deepEqual((await f.docker.readState()).counts, countsAtCompletion);

  // Probe D: Crash after advance("completed") with staged present and no completedPath.
  await rm(completedPath);
  await writeFile(
    journalPath,
    JSON.stringify(syntheticCompletedJournal, null, 2) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    stagedPath,
    JSON.stringify({ schema: "lingering-staging-file" }) + "\n",
    { mode: 0o600 },
  );
  const probeDRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(probeDRun.exitCode, 0, probeDRun.stderr);
  assert.deepEqual(
    JSON.parse(probeDRun.stdout.trim()) as Web2StatePreservingUpgradeOutcome,
    outcome,
  );
  assert.equal(
    (await readPrivateJSON<CompletedWeb2UpgradeReceipt>(completedPath))
      .upgradeDigest,
    outcome.upgradeDigest,
  );
  await assert.rejects(() => lstat(journalPath), /ENOENT/);
  await assert.rejects(() => lstat(stagedPath), /ENOENT/);
  assert.deepEqual((await f.docker.readState()).counts, countsAtCompletion);

  // Boundary 2: Crash AFTER web2-upgrade-completed.json written BEFORE transient journal/staging cleanup.
  await writeFile(
    journalPath,
    JSON.stringify(syntheticCompletedJournal, null, 2) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    stagedPath,
    JSON.stringify({ schema: "lingering-staging-file" }) + "\n",
    { mode: 0o600 },
  );
  const boundary2Run = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(boundary2Run.exitCode, 0, boundary2Run.stderr);
  assert.deepEqual(
    JSON.parse(boundary2Run.stdout.trim()) as Web2StatePreservingUpgradeOutcome,
    outcome,
  );
  await assert.rejects(() => lstat(journalPath), /ENOENT/);
  await assert.rejects(() => lstat(stagedPath), /ENOENT/);
  assert.deepEqual((await f.docker.readState()).counts, countsAtCompletion);

  // Probe C rerun: Lost success reply AFTER clean completion (only web2-upgrade-completed.json remains).
  const boundary3Run = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(boundary3Run.exitCode, 0, boundary3Run.stderr);
  assert.deepEqual(
    JSON.parse(boundary3Run.stdout.trim()) as Web2StatePreservingUpgradeOutcome,
    outcome,
  );
  assert.equal(
    await readFile(ingressConfigPath, "utf8"),
    expectedSuccessorIngress,
    "completed upgrade must leave ingress.Caddyfile matching successor renderPublicIngress",
  );
  assert.deepEqual((await f.docker.readState()).counts, countsAtCompletion);
});

test("fail-closed negative controls: embedded keys, invalid authority/mirrors, schema drift, downgrade, and conflicting receipts", async (t) => {
  const f = await createDisposableInstallationFixture(t);
  const baselineStops = (await f.docker.readState()).counts.stop;

  // 1. Embedded private key in CLI configuration is refused immediately.
  const badKeyCfg = join(f.root, "bad-key-config.json");
  await f.writeCliConfig(
    {
      trust: {
        keyId: "bad-privateKey-embedded",
        spki: f.trust.spki,
      },
    },
    badKeyCfg,
  );
  const badKeyRun = await runOperatorCli(badKeyCfg, "upgrade");
  assert.notEqual(badKeyRun.exitCode, 0);
  assert.match(badKeyRun.stderr, /production_issuer_private_key_refused/);
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);

  // 2. Reused gen-1 approval signature refused with zero container stops.
  const gen1Approval = await f.signControllerApproval(
    1,
    f.gen1Bootstrap.body.artifactDigest as Hex,
    f.gen1Bootstrap.body.sourceDigest as Hex,
    f.gen1TargetDigest,
  );
  const reusedApprovalCfg = join(f.root, "reused-approval.json");
  await f.writeCliConfig(
    { controllerApproval: gen1Approval },
    reusedApprovalCfg,
  );
  const negJournalPath = join(f.dirs.plan, "web2-upgrade-journal.json");
  const reusedRun = await runOperatorCli(reusedApprovalCfg, "upgrade");
  await assertCliRefusal({
    label: "neg-reused-gen1-approval",
    result: reusedRun,
    expectedErrorId: "web2_installation_review_changed",
    journalPath: negJournalPath,
    expectedJournalPhase: null,
  });
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);

  // 3. Stranger controller signature refused with zero container stops.
  const stranger = privateKeyToAccount(`0x${"77".repeat(32)}`);
  const strangerApproval = await f.signControllerApproval(
    2,
    f.gen2Bootstrap.body.artifactDigest as Hex,
    f.gen2Bootstrap.body.sourceDigest as Hex,
    f.gen2TargetDigest,
    stranger,
  );
  const strangerCfg = join(f.root, "stranger-approval.json");
  await f.writeCliConfig({ controllerApproval: strangerApproval }, strangerCfg);
  const strangerRun = await runOperatorCli(strangerCfg, "upgrade");
  await assertCliRefusal({
    label: "neg-stranger-approval",
    result: strangerRun,
    expectedErrorId: "controller_proof_invalid",
    journalPath: negJournalPath,
    expectedJournalPhase: null,
  });
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);

  // 4. Malformed COMMUNITY_MIRRORS_JSON refused with zero container stops.
  const badMirrorPolicyBody: Web2RuntimeBindingPolicy = {
    ...structuredClone(f.successorPolicy.body),
    graph: {
      ...structuredClone(f.successorPolicy.body.graph),
      applicationBindings: [
        {
          name: "COMMUNITY_MIRRORS_JSON",
          text: JSON.stringify(["https://not-a-cid.example"]),
        },
      ],
    },
  };
  const badMirrorCfg = join(f.root, "bad-mirror.json");
  await f.writeCliConfig(
    {
      successorPolicy: signRecord(badMirrorPolicyBody, f.trust, f.signingKey),
    },
    badMirrorCfg,
  );
  const badMirrorRun = await runOperatorCli(badMirrorCfg, "upgrade");
  assert.notEqual(badMirrorRun.exitCode, 0);
  assert.match(badMirrorRun.stderr, /invalid_community_mirrors/);
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);

  // 4b. Pre-stop successor image missing on daemon refused with ZERO stops!
  const missingImgState = await f.docker.readState();
  const savedImages = [...missingImgState.availableImages];
  missingImgState.availableImages = [f.gen1Bootstrap.body.imageId];
  await f.docker.writeState(missingImgState);
  const missingImgRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  await assertCliRefusal({
    label: "neg-missing-successor-image",
    result: missingImgRun,
    expectedErrorId: "backend_command_failed_or_custody_uncertain",
    journalPath: negJournalPath,
    expectedJournalPhase: "staged",
  });
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);
  assert.equal((await f.docker.readState()).containers[0]?.State.Running, true);

  // 4c. Pre-stop daemon-effective Config digest mismatch refused with ZERO stops!
  const driftState = await f.docker.readState();
  driftState.availableImages = savedImages;
  driftState.injectConfigDriftImage = f.gen2Bootstrap.body.imageId;
  await f.docker.writeState(driftState);
  const driftRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.notEqual(driftRun.exitCode, 0);
  assert.match(driftRun.stderr, /successor_daemon_config_digest_mismatch/);
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);
  assert.equal((await f.docker.readState()).containers[0]?.State.Running, true);
  // Restore clean image & clear preflight journal so subsequent negative controls start clean.
  const cleanState = await f.docker.readState();
  cleanState.injectConfigDriftImage = null;
  await f.docker.writeState(cleanState);
  await rm(join(f.dirs.plan, "web2-upgrade-journal.json"), { force: true });
  await rm(join(f.dirs.plan, "web2-upgrade-staged.json"), { force: true });
  await rm(join(f.dirs.plan, "web2-upgrade-bound-runtime.json"), { force: true });
  await rm(join(f.dirs.plan, "web2-upgrade-admission.json"), { force: true });
  await rm(join(f.dirs.plan, "web2-upgrade-prior-admission.json"), { force: true });
  await rm(join(f.dirs.plan, "web2-upgrade-prior-launch.json"), { force: true });

  // 4d. Target spec mismatch against local signed predecessor refused with ZERO stops!
  const badMountPolicyBody: Web2RuntimeBindingPolicy = {
    ...structuredClone(f.successorPolicy.body),
    target: {
      ...structuredClone(f.successorPolicy.body.target),
      containers: f.successorPolicy.body.target.containers.map((c) => ({
        ...c,
        mounts: c.mounts.map((m) =>
          m.source === f.dirs.database
            ? { ...m, target: "/wrong/database/path" }
            : m,
        ),
      })),
    },
  };
  const badMountCfg = join(f.root, "bad-mount.json");
  await f.writeCliConfig(
    { successorPolicy: signRecord(badMountPolicyBody, f.trust, f.signingKey) },
    badMountCfg,
  );
  const badMountRun = await runOperatorCli(badMountCfg, "upgrade");
  assert.notEqual(badMountRun.exitCode, 0);
  assert.match(badMountRun.stderr, /web2_upgrade_target_durable_mount_changed/);
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);

  // 5. Conflicting web2-upgrade-completed.json refused with zero container stops.
  const completedPath = join(f.dirs.plan, "web2-upgrade-completed.json");
  await writeFile(
    completedPath,
    JSON.stringify({
      schema: "pirate.web2-state-preserving-upgrade-completed/1",
      installationId: f.installationId,
      durableScope: f.durableScope,
      originalPlanDigest: "a".repeat(64),
      originalDigest: "b".repeat(64),
      previousGeneration: 1,
      generation: 2,
      previousReleaseSha256: "c".repeat(64),
      releaseSha256: "d".repeat(64),
      priorPolicyDigest: "e".repeat(64),
      successorPolicyDigest: "f".repeat(64),
      successorBootstrapDigest: "1".repeat(64),
      controllerApprovalDigest: "2".repeat(64),
      targetDigest: "3".repeat(64),
      upgradeDigest: "4".repeat(64),
    }) + "\n",
    { mode: 0o600 },
  );
  const conflictRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.notEqual(conflictRun.exitCode, 0);
  assert.match(conflictRun.stderr, /web2_upgrade_completed_conflict/);
  assert.equal((await f.docker.readState()).counts.stop, baselineStops);
  await rm(completedPath);

  // 6. Execute valid upgrade so we can test direct D1 downgrade / schema-drift / uninitialized-upgrade refusals.
  const okRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(okRun.exitCode, 0, okRun.stderr);
  const upgradeRecord = await readPrivateJSON<Web2NativeUpgrade>(
    join(f.dirs.plan, "web2-upgrade.json"),
  );
  const originalNative = await readPrivateJSON<Web2NativeOriginal>(
    join(f.dirs.plan, "web2-original-native.json"),
  );

  // Stop gen-2 before directly inspecting/probing the persisted D1 database.
  const gen2Id = (await f.docker.readState()).containers[0]!.Id;
  await execFileAsync(f.docker.docker, [
    "container",
    "stop",
    "--time",
    "30",
    gen2Id,
  ]);

  const probeMf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('probe'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: { DB: `database-${f.durableScope}` },
    r2Buckets: { MEDIA: `objects-${f.durableScope}` },
    d1Persist: f.dirs.database,
    r2Persist: f.dirs.objects,
  });
  try {
    const db = await probeMf.getD1Database("DB");
    const media = (await probeMf.getR2Bucket("MEDIA")) as unknown as R2Bucket;

    // 6a. Downgrade attempt via maintenance.bootstrap.mjs with gen-1 release plan refuses!
    await assert.rejects(
      maintenanceBootstrap.fetch(
        new Request("http://maintenance.internal/initialize", { method: "POST" }),
        {
          DB: db,
          MEDIA: media,
          MIGRATION_PLAN_JSON: JSON.stringify(f.gen1MigrationPlan),
          NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(originalNative),
        },
      ),
      /Migration ledger changed/,
    );

    // 6b. Downgrade attempt at runtime (gen-1 env without NATIVE_APPLICATION_UPGRADE_JSON against upgraded DB) returns 503!
    const downgradeAppRes = await linuxApplication.fetch(
      new Request(f.origin + "/.well-known/pirate-client.json"),
      {
        DB: db,
        MEDIA: media,
        JOBS: { send: async () => {} },
        ASSETS: { fetch: async () => new Response("ok") },
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(
          f.gen1OriginalPlanBody.draft.deployment,
        ),
        NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(originalNative),
        COMMUNITY_NAME: f.gen1OriginalPlanBody.draft.name,
        PLAN_ID: f.gen1OriginalPlanBody.draft.deployment.planId,
      } as unknown as Parameters<typeof linuxApplication.fetch>[1],
    );
    assert.equal(downgradeAppRes.status, 503);
    assert.equal(
      ((await downgradeAppRes.json()) as { error: string }).error,
      "web2_native_upgrade_required",
    );

    // 6c. Unauthorized schema overlay plan refuses with web2_schema_plan_invalid!
    const driftedOverlay: Web2SchemaPlan = {
      schema: "pirate.linux-web2-schema/1",
      overlays: [
        ...f.gen2MigrationPlan.web2Schema.overlays,
        {
          name: "unauthorized-drift.sql",
          sha256: hash("CREATE TABLE unauthorized_drift(id INT);"),
          sql: "CREATE TABLE unauthorized_drift(id INT);",
          statements: ["CREATE TABLE unauthorized_drift(id INT);"],
        },
      ],
    };
    await assert.rejects(
      () =>
        upgradeWeb2Schema(
          db,
          driftedOverlay,
          {
            migrations: f.gen2MigrationPlan.migrations,
            previousReleaseSha256: f.gen1MigrationPlan.releaseSha256,
            releaseSha256: f.gen2MigrationPlan.releaseSha256,
            originalRaw: nativeCanonical(originalNative),
            upgradeRaw: nativeCanonical(upgradeRecord),
          },
        ),
      /web2_schema_plan_invalid/,
    );
  } finally {
    await probeMf.dispose();
  }

  // 6d. Uninitialized NATIVE_APPLICATION_UPGRADE_JSON + unauthorized DDL drift against a fresh gen-1-only DB refuse!
  const uninitMf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('uninit'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
    r2Buckets: ["MEDIA"],
  });
  try {
    const db = await uninitMf.getD1Database("DB");
    const media = (await uninitMf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
    const initGen1Only = await maintenanceBootstrap.fetch(
      new Request("http://maintenance.internal/initialize", { method: "POST" }),
      {
        DB: db,
        MEDIA: media,
        MIGRATION_PLAN_JSON: JSON.stringify(f.gen1MigrationPlan),
        NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(originalNative),
      },
    );
    assert.equal(initGen1Only.status, 200);
    const uninitRes = await linuxApplication.fetch(
      new Request(f.origin + "/.well-known/pirate-client.json"),
      {
        DB: db,
        MEDIA: media,
        JOBS: { send: async () => {} },
        ASSETS: { fetch: async () => new Response("ok") },
        COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(
          f.gen1OriginalPlanBody.draft.deployment,
        ),
        NATIVE_APPLICATION_ORIGINAL_JSON: nativeCanonical(originalNative),
        NATIVE_APPLICATION_UPGRADE_JSON: nativeCanonical(upgradeRecord),
        COMMUNITY_NAME: f.gen1OriginalPlanBody.draft.name,
        PLAN_ID: f.gen1OriginalPlanBody.draft.deployment.planId,
      } as unknown as Parameters<typeof linuxApplication.fetch>[1],
    );
    assert.equal(uninitRes.status, 503);
    assert.equal(
      ((await uninitRes.json()) as { error: string }).error,
      "web2_native_upgrade_uninitialized",
    );
    // Unauthorized table added to D1 refuses upgradeWeb2Schema with web2_schema_refusal!
    await db.prepare("CREATE TABLE unauthorized_drift(id TEXT)").run();
    await assert.rejects(
      () =>
        upgradeWeb2Schema(db, f.gen2MigrationPlan.web2Schema, {
          migrations: f.gen2MigrationPlan.migrations,
          previousReleaseSha256: f.gen1MigrationPlan.releaseSha256,
          releaseSha256: f.gen2MigrationPlan.releaseSha256,
          originalRaw: nativeCanonical(originalNative),
          upgradeRaw: nativeCanonical(upgradeRecord),
        }),
      /web2_schema_refusal/,
    );
  } finally {
    await uninitMf.dispose();
  }
});

test("multi-container partial create reconciles existing container without recreation and creates remaining containers", async (t) => {
  const baseTmp = await releaseSafeTempRoot();
  const root = await mkdtemp(join(baseTmp, "pirate-web2-partial-create-"));
  await chmod(root, 0o700);
  const dirs = {
    lease: join(root, "lease"),
    dockerConfig: join(root, "docker-config"),
    maintenance: join(root, "maintenance"),
    resources: join(root, "resources"),
    output: join(root, "output"),
    state: join(root, "state"),
    db: join(root, "state/db"),
    aux: join(root, "state/aux"),
    plan: join(root, "plan"),
  };
  for (const d of Object.values(dirs)) await mkdir(d, { recursive: true, mode: 0o700 });

  const daemonId = "DAEMON-PARTIAL-CREATE-01";
  const networkId = hash("network:partial-create");
  const installationId = "linux-web2-partial-create";
  const imgA = "sha256:" + hash("img:multi-a");
  const imgB = "sha256:" + hash("img:multi-b");
  const logFile = join(root, "container.log");
  await writeFile(logFile, "", { mode: 0o600 });

  const makeSpec = (key: string, name: string, imageId: string, stateDir: string): InstalledContainer => {
    const argv = ["/opt/release/node", "/opt/release/run.mjs", key];
    const cfg = {
      Image: imageId,
      Entrypoint: [argv[0]!],
      Cmd: argv.slice(1),
      User: "1000:1000",
      Hostname: name,
      Labels: { "io.pirate.installation": installationId, "io.pirate.resource": key },
    };
    return {
      key,
      name,
      imageId,
      configurationDigest: canonicalDigest(cfg),
      ingress: false,
      user: "1000:1000",
      argv,
      roles: [key],
      network: networkId,
      ports: [],
      mounts: [
        { source: stateDir, target: stateDir, readOnly: false },
        { source: dirs.plan, target: dirs.plan, readOnly: true },
      ],
    };
  };
  const specA = makeSpec("application", "pirate-multi-a", imgA, dirs.db);
  const specB = makeSpec("worker", "pirate-multi-b", imgB, dirs.aux);

  const docker = await createUpgradeDockerStub(root, {
    daemonId,
    networkId,
    containerScript: DISPOSABLE_CONTAINER_SCRIPT,
    logFile,
    availableImages: [imgA, imgB],
    containers: [],
    counts: { create: 0, start: 0, stop: 0, rm: 0 },
    injectLostReply: "create", // Crash right after container A is created, BEFORE container B!
  });
  const sock = join(root, "docker.sock");
  const srv = createNetServer();
  srv.listen(sock);
  await once(srv, "listening");
  await chmod(sock, 0o600);

  t.after(async () => {
    await docker.stopAllProcesses();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  const self = await processIdentity(process.pid);
  assert(self);
  const lease = await acquireOperation(
    dirs.lease,
    "partial-create-op",
    installationId,
    { test: "partial-create" },
    self.pidNamespace,
  );
  const target: InstalledTarget = {
    installationId,
    daemonId,
    docker: docker.docker,
    dockerSha256: docker.dockerSha256,
    socket: sock,
    dockerConfig: dirs.dockerConfig,
    stateRoot: root,
    maintenanceDirectory: dirs.maintenance,
    resourceDirectory: dirs.resources,
    outputDirectory: dirs.output,
    cwd: root,
    environment: { HOME: process.env.HOME },
    hostWriters: [],
    allowedReadOnlyRoots: [dirs.plan],
    allowedWritableRoots: [dirs.state],
    containers: [specA, specB],
  };

  const controller = await createLocalController(target, lease);
  try {
    // First attempt creates container A and loses its reply (leaving partial state: 1 created, 1 missing!).
    await assert.rejects(() =>
      controller.reconcileCreatedForUpgrade(
        AbortSignal.timeout(30_000),
        async () => lease.assertHeld(),
      ),
    );
    const mid = await docker.readState();
    assert.equal(mid.counts.create, 1);
    assert.equal(mid.containers.length, 1);
    assert.equal(mid.containers[0]!.Name, "/pirate-multi-a");

    // Retry MUST verify container A without recreating it and create ONLY container B!
    const reconciled = await controller.reconcileCreatedForUpgrade(
      AbortSignal.timeout(30_000),
      async () => lease.assertHeld(),
    );
    const after = await docker.readState();
    assert.equal(after.counts.create, 2);
    assert.equal(after.containers.length, 2);
    assert.equal(reconciled.resources.length, 2);
    assert(reconciled.resources.every((r) => r.actual?.State.Status === "created"));
  } finally {
    await controller.dispose();
  }
});

test("real local Docker daemon executes operator CLI upgrade with daemon-effective Config preflight, SIGTERM ExitCode 0, launcher initialize, and full cold restart", async (t) => {
  const realDockerBin = "/usr/bin/docker";
  const realDockerSock = "/run/docker.sock";
  let realDaemonId = "";
  let realImageId = "";
  try {
    realDaemonId = (
      await execFileAsync(realDockerBin, ["info", "--format", "{{.ID}}"])
    ).stdout.trim();
    realImageId = (
      await execFileAsync(realDockerBin, [
        "inspect",
        "--type",
        "image",
        "--format",
        "{{.Id}}",
        "node:24.18.1-bookworm",
      ])
    ).stdout.trim();
  } catch {
    t.skip("local Docker daemon or node:24.18.1-bookworm image unavailable");
    return;
  }
  assert(realDaemonId.length > 0 && /^sha256:[a-f0-9]{64}$/.test(realImageId));
  const realDockerSha256 = hash(await readFile(realDockerBin));

  const baseTmp = await releaseSafeTempRoot();
  const root = await mkdtemp(join(baseTmp, "pirate-web2-real-docker-"));
  await chmod(root, 0o700);

  const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
  t.after(() => hosted.close());
  hosted.state.clock = Math.floor(Date.now() / 1000) - 5;

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signingKey = privateKey.export({ format: "der", type: "pkcs8" });
  const trust: TrustAnchor = {
    keyId: "real-docker-host-issuer-v1",
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };

  const suffix = randomBytes(4).toString("hex");
  const installationId = `linux-web2-real-docker-${suffix}`;
  const durableScope = hash("durable-scope:" + installationId);
  const origin = "https://upgrade-real-docker.example";
  const originHost = new URL(origin).host;
  const upstreamPort = await reserveLoopbackPort();
  const upstreamServerName = "pirate-app.internal";
  const networkName = `pirate-upgrade-net-${suffix}`;
  const gen1ContainerName = `pirate-real-gen1-${suffix}`;
  const gen2ContainerName = `pirate-real-gen2-${suffix}`;
  const octet2 = 200 + (parseInt(suffix.slice(0, 2), 16) % 50);
  const octet3 = 10 + (parseInt(suffix.slice(2, 4), 16) % 230);
  const bridgeSubnet = `10.${octet2}.${octet3}.0/24`;
  const bridgeGateway = `10.${octet2}.${octet3}.1`;

  // Create isolated disposable Docker bridge network with explicit private subnet
  // and host TCP relay to hosted.proxyUrl.
  await execFileAsync(realDockerBin, [
    "network",
    "create",
    "--driver",
    "bridge",
    "--subnet",
    bridgeSubnet,
    "--gateway",
    bridgeGateway,
    networkName,
  ]);
  t.after(async () => {
    for (const cname of [gen1ContainerName, gen2ContainerName]) {
      await execFileAsync(realDockerBin, ["container", "rm", "-f", cname]).catch(
        () => {},
      );
    }
    await execFileAsync(realDockerBin, ["network", "rm", networkName]).catch(
      () => {},
    );
  });
  const netInfo = JSON.parse(
    (
      await execFileAsync(realDockerBin, ["network", "inspect", networkName])
    ).stdout,
  )[0] as { Id: string };
  const networkId = netInfo.Id;
  const hostedUrl = new URL(hosted.proxyUrl);
  const hostedPort = Number(hostedUrl.port);
  const bridgeRelayPort = await reserveLoopbackPort();
  const bridgeRelay = createNetServer((client) => {
    const upstream = createNetConnection(hostedPort, "127.0.0.1");
    client.pipe(upstream);
    upstream.pipe(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    bridgeRelay.once("error", reject);
    bridgeRelay.listen(bridgeRelayPort, bridgeGateway, () => resolve());
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        bridgeRelay.close(() => resolve());
      }),
  );

  const dirs = {
    control: join(root, "control"),
    keyLease: join(root, "key-lease"),
    keyAgent: join(root, "key-agent"),
    web2Signing: join(root, "web2-signing"),
    secrets: join(root, "secrets"),
    plan: join(root, "plan"),
    admission: join(root, "admission"),
    state: join(root, "state"),
    database: join(root, "state/database"),
    objects: join(root, "state/objects"),
    jobs: join(root, "state/jobs"),
    scheduler: join(root, "state/scheduler"),
    readiness: join(root, "state/readiness"),
    containerTmp: join(root, "state/tmp"),
    runtime: join(root, "runtime"),
    maintenance: join(root, "maintenance"),
    resources: join(root, "resources"),
    output: join(root, "output"),
    dockerConfig: join(root, "docker-config"),
    ingressConfig: join(root, "ingress-config"),
    ingressData: join(root, "ingress-data"),
    gen1Release: join(root, "release-gen1"),
    gen2Release: join(root, "release-gen2"),
  };
  for (const dir of Object.values(dirs)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  let keyServer: { close(): Promise<void> } | undefined;
  t.after(async () => {
    await keyServer?.close().catch(() => {});
    await restoreWritable(dirs.gen1Release);
    await restoreWritable(dirs.gen2Release);
    await rm(root, { recursive: true, force: true });
  });

  const tls = await generateSelfSignedTls(dirs.secrets, upstreamServerName);
  const upstreamCa = await readFile(tls.certificateFile);
  const ingressHttpPort = await reserveLoopbackPort();
  const ingressHttpsPort = await reserveLoopbackPort();
  const ingressCertDir = join(dirs.secrets, "ingress-tls");
  await mkdir(ingressCertDir, { recursive: true, mode: 0o700 });
  const ingressTls = await generateSelfSignedTls(ingressCertDir, originHost);
  const ingressCa = await readFile(ingressTls.certificateFile);
  const ingressPkiDir = join(dirs.ingressData, "pki", "authorities", "local");
  await mkdir(ingressPkiDir, { recursive: true, mode: 0o700 });
  await writeFile(join(ingressPkiDir, "root.crt"), ingressCa, { mode: 0o600 });
  const readbackKeyFile = join(dirs.secrets, "readback.key");
  await writeFile(readbackKeyFile, randomBytes(32), { mode: 0o600 });
  const publisherKeyFile = join(dirs.secrets, "publisher.key");
  await writeFile(publisherKeyFile, "0x" + "5".padStart(64, "0") + "\n", {
    mode: 0o600,
  });
  await writeFile(join(dirs.plan, "probe-plan.json"), "{}\n", { mode: 0o600 });
  const caddyStubPath = join(dirs.secrets, "caddy-stub.mjs");
  const caddyProxyScript = `#!${process.execPath}
import { readFileSync } from "node:fs";
import { createServer, request as httpsReq } from "node:https";
const key = readFileSync(${JSON.stringify(ingressTls.keyFile)});
const cert = readFileSync(${JSON.stringify(ingressTls.certificateFile)});
const ca = readFileSync(${JSON.stringify(tls.certificateFile)});
const server = createServer({ key, cert }, (req, res) => {
  if (req.headers.host !== ${JSON.stringify(originHost)}) {
    res.writeHead(421).end("wrong host");
    return;
  }
  const headers = { ...req.headers, host: ${JSON.stringify(originHost)} };
  const forward = httpsReq(
    {
      hostname: "127.0.0.1",
      port: ${upstreamPort},
      servername: ${JSON.stringify(upstreamServerName)},
      ca,
      method: req.method,
      path: req.url,
      headers,
      timeout: 15000,
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  forward.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end("upstream error");
  });
  req.pipe(forward);
});
server.listen(${ingressHttpsPort}, "127.0.0.1");
const stop = () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;
  await writeFile(caddyStubPath, caddyProxyScript, { mode: 0o700 });
  const signingKeyFile = join(dirs.keyAgent, "issuer.pkcs8");
  await writeFile(signingKeyFile, signingKey, { mode: 0o600 });
  const keyAuthBytes = randomBytes(32);
  const keyAuthenticationFile = join(dirs.secrets, "key-auth.bin");
  await writeFile(keyAuthenticationFile, keyAuthBytes, { mode: 0o600 });

  // Register community on local Anvil + Directory V3.
  const recognitionSigner = privateKeyToAccount(`0x${"56".repeat(32)}`);
  const recognitionPublicProfile = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("real-docker-recognition-namespace") as Hex,
    origin: "https://recognition.real-docker.example",
    signer: recognitionSigner.address.toLowerCase() as Address,
    providerBindingSha256: hashText("real-docker-provider-binding") as Hex,
  };
  const recognitionProfile = {
    ...recognitionPublicProfile,
    sha256: hashJson(recognitionPublicProfile) as Hex,
  };
  const publisherWallet = createWalletClient({
    account: hosted.accounts.publisher,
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
  const configurationPin = await preparePin(
    configurationBytes,
    "application/json",
  );
  hosted.pins.set(configurationPin.uri, configurationBytes);
  input.body.config = input.config;
  input.body.uri = configurationPin.uri;
  const prepared = await hosted.prepare(input);
  const redeemed = await hosted.post("/redeem", prepared.registrationAuth);
  assert.equal(redeemed.status, 200);
  await hosted.mine();
  const registrationTxHash = (
    redeemed.body as {
      operations: Array<{ kind: string; transactionHash?: Hex }>;
    }
  ).operations.find((op) => op.kind === "registration")?.transactionHash;
  assert(registrationTxHash);
  const regReceipt = await hosted.client.getTransactionReceipt({
    hash: registrationTxHash,
  });

  const deployment = {
    schema: "pirate.community-deployment/2" as const,
    origin,
    name: input.config.app.label,
    planId: hashText("real-docker-upgrade-plan").slice(2),
    postingPeriod: "real-docker-upgrade-period",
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

  // Build real immutable gen-1 and gen-2 release trees whose toolchain/node execs
  // native /usr/local/bin/node and whose full-launch.mjs forwards local loopback RPC
  // across the bridge gateway and runs disposable-web2-container.ts!
  const gen1ReleaseSha256 = hash("real-docker-gen1:" + GEN1_SOURCE_HEAD);
  const gen2ReleaseSha256 = hash("real-docker-gen2:" + GEN2_SOURCE_HEAD);
  const gen1MigrationPlan = await loadMigrationAndSchemaPlan(gen1ReleaseSha256);
  const gen2MigrationPlan = await loadMigrationAndSchemaPlan(gen2ReleaseSha256);

  const buildDockerReleaseTree = async (
    releaseRoot: string,
    sourceHead: string,
    sourceTree: string,
    migrationPlan: Record<string, unknown>,
    marker: string,
  ) => {
    const files = new Map<string, Uint8Array>();
    const put = (path: string, content: string) =>
      files.set(path, new TextEncoder().encode(content));
    put("toolchain/node", "#!/bin/sh\nexec /usr/local/bin/node \"$@\"\n");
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
      put(path, `// docker fixture ${marker} ${path}\n`);
    }
    if (marker !== "gen1") {
      files.set(
        "source/deploy/linux/web2-production-bootstrap.ts",
        await readFile(
          new URL("../deploy/linux/web2-production-bootstrap.ts", import.meta.url),
        ),
      );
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
    ]) {
      put(path, `// docker fixture ${marker} ${path}\n`);
    }
    put(
      "full-launch.mjs",
      `import { createServer, connect } from "node:net";
const relay = createServer((client) => {
  const up = connect(${bridgeRelayPort}, ${JSON.stringify(bridgeGateway)});
  client.pipe(up);
  up.pipe(client);
  client.on("error", () => up.destroy());
  up.on("error", () => client.destroy());
});
await new Promise((resolve, reject) => {
  relay.once("error", reject);
  relay.listen(${hostedPort}, "127.0.0.1", () => resolve());
});
process.once("SIGTERM", () => relay.close());
await import(${JSON.stringify(DISPOSABLE_CONTAINER_SCRIPT)});
`,
    );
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
    for (const path of files.keys())
      await chmod(
        join(releaseRoot, path),
        path === "toolchain/node" ? 0o555 : 0o444,
      );
    await freeze(releaseRoot);
    return signRecord<Web2BootstrapRelease>(
      {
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
        imageId: realImageId,
      },
      trust,
      signingKey,
    );
  };

  const gen1Bootstrap = await buildDockerReleaseTree(
    dirs.gen1Release,
    GEN1_SOURCE_HEAD,
    "1".repeat(40),
    gen1MigrationPlan,
    "docker-gen1",
  );
  const gen2Bootstrap = await buildDockerReleaseTree(
    dirs.gen2Release,
    GEN2_SOURCE_HEAD,
    "2".repeat(40),
    gen2MigrationPlan,
    "docker-gen2",
  );
  const gen2BootstrapFile = join(dirs.secrets, "gen2-bootstrap.json");
  await writeFile(
    gen2BootstrapFile,
    JSON.stringify(gen2Bootstrap, null, 2) + "\n",
    { mode: 0o600 },
  );

  const worktreeRoot = await realpath(process.cwd());
  const stateRoots = {
    configuration: dirs.plan,
    database: dirs.database,
    objects: dirs.objects,
    jobs: dirs.jobs,
    scheduler: dirs.scheduler,
    readiness: dirs.readiness,
  };
  const probeRealDockerConfigDigest = async (
    name: string,
    argv: string[],
  ): Promise<string> => {
    const probeName = `${name}-measure-${randomBytes(4).toString("hex")}`;
    const probeId = (
      await execFileAsync(realDockerBin, [
        "container",
        "create",
        "--pull=never",
        "--name",
        probeName,
        "--hostname",
        name,
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--restart=no",
        "--user",
        "1000:1000",
        "--network",
        networkId,
        "--label",
        `io.pirate.installation=${installationId}`,
        "--label",
        "io.pirate.resource=application",
        "--publish",
        `127.0.0.1:${upstreamPort}:8443`,
        "--entrypoint",
        argv[0]!,
        realImageId,
        ...argv.slice(1),
      ])
    ).stdout.trim();
    try {
      const inspected = JSON.parse(
        (
          await execFileAsync(realDockerBin, [
            "inspect",
            "--type",
            "container",
            probeId,
          ])
        ).stdout,
      )[0] as { Config: unknown };
      return canonicalDigest(inspected.Config);
    } finally {
      await execFileAsync(realDockerBin, ["container", "rm", probeId]).catch(
        () => {},
      );
    }
  };

  const makeRealDockerSpec = async (
    releaseRoot: string,
    containerName: string,
  ): Promise<InstalledContainer> => {
    const argv = [
      join(releaseRoot, "toolchain/node"),
      join(releaseRoot, "full-launch.mjs"),
      join(dirs.plan, "web2-launch.json"),
    ];
    const configurationDigest = await probeRealDockerConfigDigest(
      containerName,
      argv,
    );
    return {
      key: "application",
      name: containerName,
      imageId: realImageId,
      configurationDigest,
      ingress: true,
      user: "1000:1000",
      argv,
      roles: [
        "application",
        "database",
        "objects",
        "jobs",
        "scheduler",
        "assets",
      ],
      network: networkId,
      ports: [{ ip: "127.0.0.1", host: upstreamPort, container: 8443 }],
      mounts: [
        { source: releaseRoot, target: releaseRoot, readOnly: true },
        { source: worktreeRoot, target: worktreeRoot, readOnly: true },
        { source: dirs.plan, target: dirs.plan, readOnly: true },
        { source: dirs.secrets, target: dirs.secrets, readOnly: true },
        { source: dirs.admission, target: dirs.admission, readOnly: true },
        { source: dirs.maintenance, target: dirs.maintenance, readOnly: true },
        { source: dirs.database, target: dirs.database, readOnly: false },
        { source: dirs.objects, target: dirs.objects, readOnly: false },
        { source: dirs.jobs, target: dirs.jobs, readOnly: false },
        { source: dirs.scheduler, target: dirs.scheduler, readOnly: false },
        { source: dirs.readiness, target: dirs.readiness, readOnly: false },
        { source: dirs.runtime, target: dirs.runtime, readOnly: false },
        { source: dirs.containerTmp, target: "/tmp", readOnly: false },
      ],
    };
  };

  const gen1Spec = await makeRealDockerSpec(dirs.gen1Release, gen1ContainerName);
  const gen2Spec = await makeRealDockerSpec(dirs.gen2Release, gen2ContainerName);

  const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
  const hostFingerprint = canonicalDigest({
    machineId,
    daemonId: realDaemonId,
    installationId,
    stateRoot: root,
  });

  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin,
    upstream: `https://127.0.0.1:${upstreamPort}`,
    upstreamServerName,
    upstreamCaFile: tls.certificateFile,
    upstreamCaSha256: tls.caSha256,
    executable: caddyStubPath,
    executableSha256: hash(await readFile(caddyStubPath)),
    configurationFile: join(dirs.ingressConfig, "Caddyfile"),
    dataDirectory: dirs.ingressData,
    httpPort: ingressHttpPort,
    httpsPort: ingressHttpsPort,
    tls: { kind: "local-fixture-ca" },
  };

  const makeTarget = (spec: InstalledContainer): InstalledTarget => ({
    installationId,
    daemonId: realDaemonId,
    docker: realDockerBin,
    dockerSha256: realDockerSha256,
    socket: realDockerSock,
    dockerConfig: dirs.dockerConfig,
    stateRoot: root,
    maintenanceDirectory: dirs.maintenance,
    resourceDirectory: dirs.resources,
    outputDirectory: dirs.output,
    cwd: root,
    environment: { HOME: process.env.HOME, PATH: "/usr/bin:/bin" },
    hostWriters: [],
    allowedReadOnlyRoots: [
      dirs.gen1Release,
      dirs.gen2Release,
      worktreeRoot,
      dirs.plan,
      dirs.secrets,
      dirs.admission,
      dirs.maintenance,
    ],
    allowedWritableRoots: [dirs.state, dirs.runtime],
    containers: [spec],
  });

  const makeGraph = (
    releaseRoot: string,
    extraBindings: NativeGraph["applicationBindings"] = [],
  ): Omit<NativeGraph, "directoryRuntimeBinding"> => ({
    installationId,
    durableScope,
    releaseRoot,
    schemaPath: join(releaseRoot, "workerd.capnp"),
    stateRoots,
    socket: join(dirs.runtime, "control.sock"),
    applicationBindings: [
      { name: "APPLICATION_PROFILE_HASH", text: hashText("real-docker-app") },
      {
        name: "RECOGNITION_PROFILE_JSON",
        text: JSON.stringify(recognitionProfile),
      },
      ...extraBindings,
    ],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: { scope: durableScope },
    maintenanceConfiguration: { scope: durableScope },
    allowedOrigins: [origin, hosted.proxyUrl],
    secretBindings: [
      { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile },
    ],
    listenAddress: "0.0.0.0:8443",
    tls: { keyFile: tls.keyFile, certificateFile: tls.certificateFile },
    migrationPlanFile: join(releaseRoot, "migration-plan.json"),
    probePlanFile: join(dirs.plan, "probe-plan.json"),
    readbackKeyFile,
  });

  const gen1Target = makeTarget(gen1Spec);
  const gen2Target = makeTarget(gen2Spec);
  const nowMs = Date.now();
  const currentAdmissionFile = join(dirs.admission, "web2-host-admission.json");
  const activationFile = join(dirs.admission, "web2-publishing-activation.json");

  const priorPolicyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    installationId,
    generation: 1,
    issuedAt: nowMs - 120_000,
    expiresAt: nowMs + 86_400_000,
    origin,
    hostFingerprint,
    bootstrapArtifactDigest: gen1Bootstrap.body.artifactDigest,
    bootstrapSourceDigest: gen1Bootstrap.body.sourceDigest,
    bindingDirectory: dirs.plan,
    currentAdmissionFile,
    nativeRuntimeDirectory: dirs.runtime,
    publisherCustody: {
      keyReference: "publisher-signing-key",
      generation: 1,
      publisher: input.config.publisher,
    },
    target: gen1Target,
    ingress,
    graph: makeGraph(dirs.gen1Release, []),
  };
  const successorPolicyBody: Web2RuntimeBindingPolicy = {
    ...priorPolicyBody,
    generation: 2,
    bootstrapArtifactDigest: gen2Bootstrap.body.artifactDigest,
    bootstrapSourceDigest: gen2Bootstrap.body.sourceDigest,
    target: gen2Target,
    graph: makeGraph(dirs.gen2Release, [
      {
        name: "COMMUNITY_MIRRORS_JSON",
        text: JSON.stringify([QUALIFIED_MIRROR_CID]),
      },
    ]),
  };
  const priorPolicy = signRecord(priorPolicyBody, trust, signingKey);
  const successorPolicy = signRecord(successorPolicyBody, trust, signingKey);

  const {
    communityId: _c,
    communityKey: _k,
    installationId: _i,
    ...directoryDeployment
  } = draft.enrollment.profile;
  const chain: Web2ChainAuthority = {
    client: hosted.client,
    send: communityIpfsTransport(deployment),
    now: () => BigInt(Math.floor(Date.now() / 1000)),
    maxSafeBlockAgeSeconds: 600n,
    deployment: directoryDeployment,
    registrar: hosted.policy.registrar,
    registrarRevision: BigInt(hosted.policy.registrarRevision),
  };

  const gen1Evidence = await authenticateWeb2Enrollment(chain, draft);
  const gen1TargetDigest = web2TargetDigest(gen1Target, ingress, dirs.runtime);
  const gen2TargetDigest = web2TargetDigest(gen2Target, ingress, dirs.runtime);
  const gen1OriginalPlanBody: Web2InstallPlan = {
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
  const signedOriginalPlan = signRecord(gen1OriginalPlanBody, trust, signingKey);
  await writeFile(
    join(dirs.plan, "web2-original.json"),
    JSON.stringify(signedOriginalPlan, null, 2) + "\n",
    { mode: 0o600 },
  );

  // Write gen-1 admission & launch files.
  const signedGen1Admission = signRecord<Web2HostAdmission>(
    {
      schema: "pirate.linux-web2-host-admission/1",
      installationId,
      directoryInstallationId: draft.enrollment.installationId,
      communityId: draft.enrollment.communityId,
      generation: 1,
      issuedAt: nowMs - 60_000,
      expiresAt: nowMs + 86_400_000,
      hostFingerprint,
      releaseArtifactDigest: gen1Bootstrap.body.artifactDigest,
      targetDigest: gen1TargetDigest,
      draftDigest: canonicalDigest(draft),
      revokedPlanIds: [],
    },
    trust,
    signingKey,
  );
  await writeFile(
    currentAdmissionFile,
    JSON.stringify(signedGen1Admission, null, 2) + "\n",
    { mode: 0o600 },
  );
  const gen1Graph: NativeGraph = {
    ...structuredClone(priorPolicyBody.graph),
    directoryRuntimeBinding: JSON.stringify(deployment),
    applicationBindings: [
      ...structuredClone(priorPolicyBody.graph.applicationBindings),
      { name: "COMMUNITY_NAME", text: draft.name },
      { name: "PLAN_ID", text: draft.deployment.planId },
    ],
  };
  const gen1FullRelease: FullRelease = {
    ...structuredClone(gen1Bootstrap.body),
    schema: "pirate.complete-linux-web2-release/1",
    graph: gen1Graph,
    requiredRoles: gen1Graph.requiredRoles,
  };
  const signedGen1Release = signRecord(gen1FullRelease, trust, signingKey);
  const signedGen1AppRelease = signRecord(
    web2ApplicationReleaseBody(gen1FullRelease),
    trust,
    signingKey,
  );
  await writeFile(
    join(dirs.plan, "web2-launch.json"),
    JSON.stringify(
      {
        schema: "pirate.linux-web2-launch/1",
        release: signedGen1Release,
        applicationRelease: signedGen1AppRelease,
        trust,
        currentAdmissionFile,
        minimumGeneration: 1,
        privateRuntimeDirectory: dirs.runtime,
        maintenanceDirectory: dirs.maintenance,
      } satisfies Web2LaunchConfiguration,
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );

  // Create and start the REAL gen-1 Docker container via createLocalController!
  const selfProc = await processIdentity(process.pid);
  assert(selfProc);
  const bootLease = await acquireOperation(
    dirs.keyLease,
    "real-docker-key-and-boot",
    installationId,
    { kind: "real-docker-test" },
    selfProc.pidNamespace,
  );
  const gen1Controller = await createLocalController(gen1Target, bootLease);
  try {
    await gen1Controller.create(AbortSignal.timeout(60_000), async () =>
      bootLease.assertHeld(),
    );
    await gen1Controller.start(AbortSignal.timeout(60_000), async () =>
      bootLease.assertHeld(),
    );
  } finally {
    await gen1Controller.dispose();
  }
  await waitForUpstreamReady(
    upstreamPort,
    upstreamCa,
    upstreamServerName,
    originHost,
    30_000,
  );

  // Populate gen-1 over REAL HTTPS through Docker port publish: MOSS login + owner profile!
  const ownerAccount = hosted.accounts.controller;
  const chRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/auth/challenge",
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ address: ownerAccount.address }),
  });
  assert.equal(chRes.status, 200);
  const ch = JSON.parse(chRes.body.toString("utf8")) as {
    id: string;
    message: string;
  };
  const vRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/auth/verify",
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({
      id: ch.id,
      signature: await ownerAccount.signMessage({ message: ch.message }),
    }),
  });
  assert.equal(vRes.status, 200);
  const sessionCookie = extractCookieHeader(vRes.headers);
  const gen1Sess = JSON.parse(
    (
      await httpsCall({
        port: upstreamPort,
        ca: upstreamCa,
        serverName: upstreamServerName,
        host: originHost,
        path: "/api/session",
        headers: { cookie: sessionCookie },
      })
    ).body.toString("utf8"),
  ) as { authenticated: boolean; authorId: Hex; mossAddress: string; csrf: string };
  assert.equal(gen1Sess.authenticated, true);

  const pPut = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/profile/owner",
    method: "PUT",
    headers: {
      origin,
      cookie: sessionCookie,
      "x-csrf-token": gen1Sess.csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      mutationId: "44444444-4444-4444-8444-444444444444",
      expectedRevision: 0,
      displayName: "Docker Steward",
      bio: "Verified on real local Docker daemon",
      avatarRef: null,
      coverRef: null,
    }),
  });
  assert.equal(pPut.status, 200);
  const gen1Owner = JSON.parse(
    (
      await httpsCall({
        port: upstreamPort,
        ca: upstreamCa,
        serverName: upstreamServerName,
        host: originHost,
        path: "/api/profile/owner",
        headers: { cookie: sessionCookie },
      })
    ).body.toString("utf8"),
  ) as { accountId: string };

  // Publish song on-chain + seed D1 obligations & R2 audio while gen-1 is stopped, then restart gen-1!
  const audioBytes = new Uint8Array(4096);
  for (let i = 0; i < audioBytes.length; i++)
    audioBytes[i] = (i * 41 + 7) & 0xff;
  const audioPin = await preparePin(audioBytes, "audio/mpeg");
  hosted.pins.set(audioPin.uri, audioBytes);
  const postId = hashText("real-docker-post-4") as Hex;
  const lyricsObj = createLyrics(
    {
      chainId: 6343,
      postsContract: input.config.postsContract,
      communityId: input.config.communityId,
      postId,
    },
    "Real Docker line one\nReal Docker line two",
    "en",
  );
  const lyricsBytes = new TextEncoder().encode(canonical(lyricsObj));
  const lyricsPin = await preparePin(lyricsBytes, "application/json");
  hosted.pins.set(lyricsPin.uri, lyricsBytes);
  const reservationId = hashText("real-docker-res") as Hex;
  const recordingId = hashText("real-docker-rec") as Hex;
  const intentJson = canonical({
    communityId: input.config.communityId,
    postId,
    reservationId,
    recordingId,
  });
  const intentSha256 = hashText(intentJson) as Hex;
  const postManifest = validatePost({
    schema: "pirate.community-post/4" as const,
    chainId: 6343 as const,
    postsContract: input.config.postsContract,
    communityId: input.config.communityId,
    postId,
    authorId: gen1Sess.authorId,
    kind: "song" as const,
    revision: 1,
    configurationRevision: input.config.configurationRevision,
    publishedAt: hosted.state.clock,
    title: "Real Docker Signal",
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
      evidenceSha256: hashText("real-docker-ev") as Hex,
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
  const postManifestPin = await preparePin(
    postManifestBytes,
    "application/json",
  );
  hosted.pins.set(postManifestPin.uri, postManifestBytes);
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
        gen1Sess.authorId,
        0,
        postManifestPin.sha256,
        postManifestPin.uri,
      ],
    }),
  });
  await hosted.mine();

  await execFileAsync(realDockerBin, [
    "container",
    "stop",
    "--time",
    "30",
    gen1ContainerName,
  ]);
  const seedMf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('seed'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: { DB: `database-${durableScope}` },
    r2Buckets: { MEDIA: `objects-${durableScope}` },
    d1Persist: dirs.database,
    r2Persist: dirs.objects,
  });
  try {
    const db = await seedMf.getD1Database("DB");
    const media = (await seedMf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
    const subId = "55555555-5555-4555-8555-555555555555";
    const jobId = "66666666-6666-4666-8666-666666666666";
    const nowSec = hosted.state.clock;
    await media.put(`submissions/${subId}/audio.mp3`, audioBytes, {
      httpMetadata: { contentType: "audio/mpeg" },
    });
    await db.batch([
      db
        .prepare(
          `INSERT INTO media_submissions(
            submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
            metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
            object_key,upload_state,object_etag,created_at,sealed_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          subId,
          gen1Owner.accountId,
          gen1Sess.authorId,
          postId,
          "idem-real-docker-1",
          hashText("req-real-docker-1"),
          JSON.stringify({
            title: postManifest.title,
            language: postManifest.language,
            rating: postManifest.rating,
            lyricsText: lyricsObj.sourceText,
          }),
          ownerAccount.address.toLowerCase(),
          JSON.stringify({ mode: "owner_curated" }),
          audioPin.sha256,
          audioBytes.byteLength,
          `submissions/${subId}/audio.mp3`,
          "sealed",
          "etag-real-docker-1",
          nowSec,
          nowSec,
        ),
      db
        .prepare(
          `INSERT INTO publication_jobs(
            job_id,submission_id,input_hash,authority_json,phase,
            progress_json,revision,due_at,created_at,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          jobId,
          subId,
          hashText("job-real-docker-1"),
          JSON.stringify({ policy: { version: CATALOG_OWNER_POLICY_VERSION } }),
          "publication",
          JSON.stringify({ transactionHash: publishTxHash }),
          1,
          nowSec,
          nowSec,
          nowSec,
        ),
      db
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
      db
        .prepare(
          "UPDATE publication_jobs SET phase='published', updated_at=? WHERE job_id=?",
        )
        .bind(nowSec, jobId),
    ]);
  } finally {
    await seedMf.dispose();
  }
  await execFileAsync(realDockerBin, ["container", "start", gen1ContainerName]);
  await waitForUpstreamReady(
    upstreamPort,
    upstreamCa,
    upstreamServerName,
    originHost,
    30_000,
  );

  // Start real managed key agent & write operator CLI config.
  const keySocket = join(dirs.keyAgent, "key-agent.sock");
  keyServer = await startManagedKeyAgent({
    directory: dirs.keyAgent,
    socket: keySocket,
    installationId,
    authenticationKey: keyAuthBytes,
    lease: bootLease,
    keys: [],
    signingKeyFile,
    trust,
    permittedProfileDigests: new Set<string>(),
    web2Signing: {
      directory: dirs.web2Signing,
      admissions: [
        {
          purpose: "full-release",
          generation: 2,
          bootstrapFile: gen2BootstrapFile,
          durableScope,
        },
        {
          purpose: "application-release",
          generation: 2,
          bootstrapFile: gen2BootstrapFile,
          durableScope,
        },
        {
          purpose: "host-admission",
          generation: 2,
          hostFingerprint,
          releaseArtifactDigest: gen2Bootstrap.body.artifactDigest,
          targetDigest: gen2TargetDigest,
        },
        {
          purpose: "install-plan",
          generation: 2,
          durableScope,
          hostFingerprint,
          releaseArtifactDigest: gen2Bootstrap.body.artifactDigest,
          releaseSourceDigest: gen2Bootstrap.body.sourceDigest,
          targetDigest: gen2TargetDigest,
          registeredPlan: {
            currentAdmissionFile: join(dirs.plan, "web2-upgrade-admission.json"),
            boundRuntimeFile: join(dirs.plan, "web2-upgrade-bound-runtime.json"),
            registrationAuthority: gen1OriginalPlanBody.registrationAuthority,
          },
        },
      ],
    },
    capturedRoots: [dirs.plan, dirs.database, dirs.objects],
  });

  const unsignedApproval = unsignedInstallationPlanCommitment({
    enrollmentId: draft.enrollment.enrollmentId,
    installationId: draft.enrollment.installationId,
    communityId: draft.enrollment.communityId,
    generation: 2,
    planId: gen1OriginalPlanBody.planId,
    durableScope,
    releaseArtifactDigest: gen2Bootstrap.body.artifactDigest as Hex,
    releaseSourceDigest: gen2Bootstrap.body.sourceDigest as Hex,
    targetDigest: gen2TargetDigest,
    hostFingerprint,
  });
  const gen2Approval: Web2InstallationPlanCommitment = {
    schema: "pirate.web2-installation-plan-commitment/1",
    ...unsignedApproval,
    controllerSignature: await hosted.accounts.controller.signTypedData(
      installationPlanCommitmentTypedData(
        parseWeb2ProfileDocument(draft.enrollment.profile),
        unsignedApproval,
      ),
    ),
  };

  const cliConfigPath = join(root, "real-docker-upgrade-op.json");
  await writeFile(
    cliConfigPath,
    JSON.stringify(
      {
        schema: "pirate.linux-web2-upgrade-operation/1",
        installationId,
        controlDirectory: dirs.control,
        trust,
        priorPolicy,
        successorBootstrap: gen2Bootstrap,
        successorPolicy,
        controllerApproval: gen2Approval,
        keyAuthenticationFile,
        keyAgent: { socket: keySocket, web2SigningDirectory: dirs.web2Signing },
        rpcTransportUrl: hosted.proxyUrl,
        policy: policyDocument(hosted.policy),
        allowHeadlessWithoutServiceBoot: true,
        readback: { expectedPostId: postId, timeoutMs: 40_000 },
      } satisfies Web2UpgradeOperationConfiguration,
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );

  // Execute the REAL operator CLI against the REAL local Docker daemon!
  const cliResult = await runOperatorCli(cliConfigPath, "upgrade");
  if (cliResult.exitCode !== 0) {
    const g1State = await execFileAsync(realDockerBin, [
      "inspect",
      "--type",
      "container",
      "--format",
      "{{json .State}}",
      gen1ContainerName,
    ]).then((r) => r.stdout.trim(), () => "missing");
    const g1Logs = await execFileAsync(realDockerBin, [
      "logs",
      gen1ContainerName,
    ]).then((r) => r.stdout + r.stderr, () => "no-logs");
    assert.fail(
      `Real Docker CLI failed: ${cliResult.stderr}\ngen1State=${g1State}\ngen1Logs=${g1Logs}`,
    );
  }
  const outcome = JSON.parse(
    cliResult.stdout.trim(),
  ) as Web2StatePreservingUpgradeOutcome;
  assert.equal(outcome.generation, 2);

  // Verify initialize receipt on disk proves upgraded=true & exact upgradeDigest.
  const initReceipt = await readPrivateJSON<{
    upgradeDigest: string;
    reply: { initialized: boolean; upgraded: boolean; upgradeDigest: string };
  }>(join(dirs.readiness, "web2-initialize-receipt.json"));
  assert.equal(initReceipt.upgradeDigest, outcome.upgradeDigest);
  assert.equal(initReceipt.reply.upgraded, true);

  // Verify gen-1 container is gone and gen-2 container is running on REAL Docker!
  await assert.rejects(() =>
    execFileAsync(realDockerBin, ["inspect", "--type", "container", gen1ContainerName]),
  );
  const gen2BeforeRestart = JSON.parse(
    (
      await execFileAsync(realDockerBin, [
        "inspect",
        "--type",
        "container",
        gen2ContainerName,
      ])
    ).stdout,
  )[0] as { State: { Running: boolean; Pid: number; ExitCode: number } };
  assert.equal(gen2BeforeRestart.State.Running, true);
  assert(gen2BeforeRestart.State.Pid > 0);

  // Execute REAL COLD RESTART on REAL Docker: stop (verify real SIGTERM ExitCode === 0!) + start!
  await execFileAsync(realDockerBin, [
    "container",
    "stop",
    "--time",
    "30",
    gen2ContainerName,
  ]);
  const gen2Stopped = JSON.parse(
    (
      await execFileAsync(realDockerBin, [
        "inspect",
        "--type",
        "container",
        gen2ContainerName,
      ])
    ).stdout,
  )[0] as { State: { Running: boolean; Pid: number; ExitCode: number } };
  assert.equal(gen2Stopped.State.Running, false);
  assert.equal(gen2Stopped.State.ExitCode, 0);

  await execFileAsync(realDockerBin, ["container", "start", gen2ContainerName]);
  await waitForUpstreamReady(
    upstreamPort,
    upstreamCa,
    upstreamServerName,
    originHost,
    30_000,
  );
  const gen2AfterRestart = JSON.parse(
    (
      await execFileAsync(realDockerBin, [
        "inspect",
        "--type",
        "container",
        gen2ContainerName,
      ])
    ).stdout,
  )[0] as { State: { Running: boolean; Pid: number } };
  assert.equal(gen2AfterRestart.State.Running, true);
  assert(
    gen2AfterRestart.State.Pid > 0 &&
      gen2AfterRestart.State.Pid !== gen2BeforeRestart.State.Pid,
  );

  // Verify ALL populated-state reads over REAL HTTPS through REAL Docker port mapping after cold restart!
  const ext = "https://jazleeuw.eth.limo";
  const cRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/.well-known/pirate-client.json",
    headers: { origin: ext },
  });
  assert.equal(cRes.status, 200);
  assert.equal(cRes.headers["access-control-allow-origin"], "*");
  assert.deepEqual(
    (JSON.parse(cRes.body.toString("utf8")) as { mirrors: string[] }).mirrors,
    [QUALIFIED_MIRROR_CID],
  );

  const feedRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/feed",
    headers: { origin: ext },
  });
  assert.equal(feedRes.status, 200);
  assert.equal(
    (
      JSON.parse(feedRes.body.toString("utf8")) as {
        posts: Array<{ manifest: { postId: string } }>;
      }
    ).posts[0]?.manifest.postId,
    postId,
  );

  const proofRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: `/api/public/posts/${postId}/proof`,
    headers: { origin: ext },
  });
  assert.equal(proofRes.status, 200);
  assert.equal(proofRes.headers["access-control-allow-origin"], "*");

  for (const [start, end] of [
    [0, 1023],
    [1024, 2047],
  ] as const) {
    const aRes = await httpsCall({
      port: upstreamPort,
      ca: upstreamCa,
      serverName: upstreamServerName,
      host: originHost,
      path: `/api/public/posts/${postId}/audio`,
      headers: { origin: ext, range: `bytes=${start}-${end}` },
    });
    assert.equal(aRes.status, 206);
    assert.equal(aRes.headers["access-control-allow-origin"], "*");
    assert.deepEqual(
      new Uint8Array(aRes.body),
      audioBytes.subarray(start, end + 1),
    );
  }

  const sessRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/session",
    headers: { cookie: sessionCookie, origin: ext },
  });
  assert.equal(sessRes.status, 200);
  assert.equal(sessRes.headers["access-control-allow-origin"], undefined);
  assert.equal(
    (JSON.parse(sessRes.body.toString("utf8")) as { authorId: string }).authorId,
    gen1Sess.authorId,
  );

  const profRes = await httpsCall({
    port: upstreamPort,
    ca: upstreamCa,
    serverName: upstreamServerName,
    host: originHost,
    path: "/api/profile/owner",
    headers: { cookie: sessionCookie },
  });
  assert.equal(profRes.status, 200);
  assert.equal(
    (
      JSON.parse(profRes.body.toString("utf8")) as {
        profile: { displayName: string };
      }
    ).profile.displayName,
    "Docker Steward",
  );
});

async function hashTree(rootDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string, prefix: string) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        out[rel] = hash(await readFile(full));
      }
    }
  }
  await walk(rootDir, "");
  return out;
}

test("S4 zero-effect rollback refusal, zero-vs-partial rollback recovery, offline completed replay/status, audio/session readback, and release input derivation", async (t) => {
  // Part A: S4 (successor already ran while journal still says "created").
  // Prove rollback makes ZERO disk/journal/container mutations and exact forward recovery succeeds,
  // including verified audio range SHA-256 + private session/profile continuity with zero secrets in receipts.
  const f1 = await createDisposableInstallationFixture(t);
  const s4State = await f1.docker.readState();
  s4State.injectLostReply = "start";
  await f1.docker.writeState(s4State);

  const journalPath = join(f1.dirs.plan, "web2-upgrade-journal.json");
  const lostStart = await runOperatorCli(f1.cliConfigPath, "upgrade");
  const journalBefore = (await assertInjectedDockerFailureReached({
    label: "s4-partA-lost-start",
    result: lostStart,
    docker: f1.docker,
    injectedField: "injectLostReply",
    journalPath,
    expectedJournalPhase: "starting",
  }))!;

  // Rewrite journal from "starting" back to "created", stop gen-2 after D1 init, and remove
  // its initialize receipt to model the exact S4 state (external start while journal says "created").
  const s4Journal: Web2UpgradeJournal = { ...journalBefore, phase: "created" };
  await writeFile(journalPath, JSON.stringify(s4Journal) + "\n", { mode: 0o600 });

  const startedGen2 = (await f1.docker.readState()).containers[0]!;
  assert.equal(startedGen2.State.Running, true);
  await execFileAsync(f1.docker.docker, ["container", "stop", "--time", "30", startedGen2.Id]);
  await rm(join(f1.dirs.readiness, "web2-initialize-receipt.json"), { force: true });

  const snapshotDirs = async () => ({
    plan: await hashTree(f1.dirs.plan),
    admission: await hashTree(f1.dirs.admission),
    maintenance: await hashTree(f1.dirs.maintenance),
    resources: await hashTree(f1.dirs.resources),
    database: await hashTree(f1.dirs.database),
    objects: await hashTree(f1.dirs.objects),
    readiness: await hashTree(f1.dirs.readiness),
  });
  const snapshotContainers = async () => {
    const st = await f1.docker.readState();
    return {
      counts: structuredClone(st.counts),
      containers: st.containers.map((c) => ({
        Id: c.Id,
        Name: c.Name,
        Status: c.State.Status,
        Running: c.State.Running,
        Pid: c.State.Pid,
        StartedAt: c.State.StartedAt,
      })),
    };
  };

  const beforeFiles = await snapshotDirs();
  const beforeDocker = await snapshotContainers();

  // S4-1: Rollback omitting successorPolicy at phase "created" refuses with zero changes!
  const noSuccessorCfg = join(f1.root, "rollback-no-successor.json");
  await f1.writeCliConfig({ successorPolicy: undefined }, noSuccessorCfg);
  const rbNoSucc = await runOperatorCli(noSuccessorCfg, "rollback");
  assert.notEqual(rbNoSucc.exitCode, 0);
  assert.match(rbNoSucc.stderr, /web2_upgrade_rollback_successor_policy_required/);
  assert.deepEqual(await snapshotDirs(), beforeFiles);
  assert.deepEqual(await snapshotContainers(), beforeDocker);

  // S4-2: Rollback with successorPolicy refuses BEFORE writing rolling_back with ZERO changes!
  const rbS4 = await runOperatorCli(f1.cliConfigPath, "rollback");
  assert.notEqual(rbS4.exitCode, 0);
  assert.match(rbS4.stderr, /web2_upgrade_rollback_successor_already_started/);
  assert.deepEqual(await snapshotDirs(), beforeFiles);
  assert.deepEqual(await snapshotContainers(), beforeDocker);
  assert.equal((await readPrivateJSON<Web2UpgradeJournal>(journalPath)).phase, "created");

  // Prepare runtime-only mode-0600 session cookie file + known audio byte range SHA-256!
  const audioRange0To1023Sha256 = hash(f1.audioBytes.subarray(0, 1024));
  const sessionCookieFile = join(f1.root, "runtime-session-cookie.txt");
  await writeFile(sessionCookieFile, f1.sessionCookie + "\n", { mode: 0o600 });

  // Verify embedded raw session cookie in CLI config is strictly refused!
  const badEmbeddedCfg = join(f1.root, "bad-embedded-cookie.json");
  const rawCfg = JSON.parse(await readFile(f1.cliConfigPath, "utf8")) as Record<string, unknown>;
  await writeFile(
    badEmbeddedCfg,
    JSON.stringify({ ...rawCfg, readback: { expectedPostId: f1.postId, sessionCookie: f1.sessionCookie } }) + "\n",
    { mode: 0o600 },
  );
  const badCookieRun = await runOperatorCli(badEmbeddedCfg, "upgrade");
  assert.notEqual(badCookieRun.exitCode, 0);
  assert.match(badCookieRun.stderr, /web2_upgrade_embedded_session_secret_refused/);

  // Exact forward recovery with audio digest + private session/profile continuity checks!
  const strictReadbackCfg = join(f1.root, "strict-readback.json");
  await f1.writeCliConfig(
    {
      readback: {
        expectedPostId: f1.postId,
        expectedPostAudioRange: "bytes=0-1023",
        expectedPostAudioRangeSha256: audioRange0To1023Sha256,
        sessionCookieFile,
        expectedSessionAuthorId: f1.gen1Session.authorId,
        expectedProfileDisplayName: f1.gen1Profile.profile.displayName,
        timeoutMs: 30_000,
      },
    },
    strictReadbackCfg,
  );
  const s4Forward = await runOperatorCli(strictReadbackCfg, "upgrade");
  assert.equal(s4Forward.exitCode, 0, s4Forward.stderr);
  const s4Outcome = JSON.parse(s4Forward.stdout.trim()) as Web2StatePreservingUpgradeOutcome;
  assert.equal(s4Outcome.generation, 2);

  // Confirm ZERO session secrets appear in CLI output or any persisted receipt!
  const cookieToken = f1.sessionCookie.split("=")[1]!;
  assert(cookieToken.length > 8);
  assert(!s4Forward.stdout.includes(cookieToken));
  for (const receiptFile of [
    join(f1.dirs.plan, "web2-upgrade-completed.json"),
    join(f1.dirs.plan, "web2-upgrade.json"),
    join(f1.dirs.readiness, "web2-initialize-receipt.json"),
  ]) {
    const content = await readFile(receiptFile, "utf8");
    assert(!content.includes(cookieToken), `session secret leaked into ${receiptFile}`);
  }

  // Part B: Offline completed replay & --action status WITHOUT remote RPC or managed key agent!
  // Simulate a lost reply with lingering journal + staged file from cleanup tail, STOP the
  // managed key agent, and point rpcTransportUrl at an unreachable port!
  await writeFile(
    journalPath,
    JSON.stringify({ ...journalBefore, phase: "completed", upgradeDigest: s4Outcome.upgradeDigest }) + "\n",
    { mode: 0o600 },
  );
  await writeFile(join(f1.dirs.plan, "web2-upgrade-staged.json"), "{}\n", { mode: 0o600 });
  await f1.keyServer.close();

  const offlineCfg = join(f1.root, "offline-replay.json");
  await f1.writeCliConfig(
    {
      rpcTransportUrl: "http://127.0.0.1:1/unreachable-offline-rpc",
      readback: {
        expectedPostId: f1.postId,
        expectedPostAudioRange: "bytes=0-1023",
        expectedPostAudioRangeSha256: audioRange0To1023Sha256,
        sessionCookieFile,
        expectedSessionAuthorId: f1.gen1Session.authorId,
        expectedProfileDisplayName: f1.gen1Profile.profile.displayName,
        timeoutMs: 30_000,
      },
    },
    offlineCfg,
  );
  const countsBeforeOffline = structuredClone((await f1.docker.readState()).counts);

  // Offline --action status works with ZERO mutations, ZERO key agent, ZERO RPC!
  const statusRun = await runOperatorCli(offlineCfg, "status");
  assert.equal(statusRun.exitCode, 0, statusRun.stderr);
  const statusBody = JSON.parse(statusRun.stdout.trim()) as Web2UpgradeOfflineStatus;
  assert.equal(statusBody.offline, true);
  assert.equal(statusBody.state, "completed");
  assert.equal(statusBody.forwardOnlyBoundaryCrossed, true);
  assert.deepEqual(statusBody.completedOutcome, s4Outcome);
  assert(!statusRun.stdout.includes(cookieToken));

  // Offline --action upgrade recovers the exact outcome, cleans up lingering tail files,
  // and executes ZERO container mutations and ZERO remote/key-agent calls!
  const offlineReplay = await runOperatorCli(offlineCfg, "upgrade");
  assert.equal(offlineReplay.exitCode, 0, offlineReplay.stderr);
  assert.deepEqual(JSON.parse(offlineReplay.stdout.trim()), s4Outcome);
  assert.deepEqual((await f1.docker.readState()).counts, countsBeforeOffline);
  await assert.rejects(() => lstat(journalPath));
  await assert.rejects(() => lstat(join(f1.dirs.plan, "web2-upgrade-staged.json")));

  // Part C: Release tooling helper deriveWeb2SuccessorInputs derives valid successor inputs!
  const derived = deriveWeb2SuccessorInputs({
    sourceHead: f1.gen2Bootstrap.body.sourceHead,
    sourceTree: f1.gen2Bootstrap.body.sourceTree,
    installedReleaseRoot: f1.gen2Bootstrap.body.root,
    imageId: f1.gen2Bootstrap.body.imageId,
    builtArtifacts: {
      files: f1.gen2Bootstrap.body.files,
      sourceHashes: f1.gen2Bootstrap.body.sourceHashes,
      execution: f1.gen2Bootstrap.body.execution,
    },
    priorPolicy: f1.priorPolicy.body,
    originalPlan: f1.gen1OriginalPlanBody,
    successorContainers: f1.successorPolicy.body.target.containers.map((c) => ({
      key: c.key,
      name: c.name,
      configurationDigest: c.configurationDigest,
      argv: c.argv,
    })),
    mirrors: [QUALIFIED_MIRROR_CID],
    issuedAt: f1.successorPolicy.body.issuedAt,
    expiresAt: f1.successorPolicy.body.expiresAt,
  });
  assert.equal(derived.successorBootstrapBody.artifactDigest, f1.gen2Bootstrap.body.artifactDigest);
  assert.equal(derived.successorBootstrapBody.sourceDigest, f1.gen2Bootstrap.body.sourceDigest);
  assert.equal(derived.successorPolicyBody.generation, 2);
  assert.equal(
    derived.successorPolicyBody.graph.schemaPath,
    join(f1.gen2Bootstrap.body.root, "workerd.capnp"),
  );
  assert.equal(derived.targetDigest, web2TargetDigest(f1.successorPolicy.body.target, f1.ingress, f1.dirs.runtime));
  assert.equal(derived.unsignedControllerCommitment.generation, 2);
  assert.equal(derived.unsignedControllerCommitment.targetDigest, derived.targetDigest);
  assert.equal(derived.controllerCommitmentTypedData.primaryType, "InstallationPlan");

  // Part D: Distinguish zero-effect rollback (rollbackEffectsApplied=false -> forward retry viable)
  // from partially applied rollback (rollbackEffectsApplied=true -> forward retry refused, rollback completes).
  const f2 = await createDisposableInstallationFixture(t);
  const f2St = await f2.docker.readState();
  f2St.injectRefusalNoEffect = "start";
  await f2.docker.writeState(f2St);
  const f2JournalPath = join(f2.dirs.plan, "web2-upgrade-journal.json");
  const f2Journal = (await assertInjectedDockerFailureReached({
    label: "s4-partD-f2-start-refusal",
    result: await runOperatorCli(f2.cliConfigPath, "upgrade"),
    docker: f2.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath: f2JournalPath,
    expectedJournalPhase: "starting",
  }))!;

  // Set journal to rolling_back with rollbackEffectsApplied=false (crash/race before any rollback effect).
  await writeFile(
    f2JournalPath,
    JSON.stringify({
      ...f2Journal,
      phase: "rolling_back",
      rollbackFromPhase: "created",
      rollbackEffectsApplied: false,
    }) + "\n",
    { mode: 0o600 },
  );
  const f2Status = JSON.parse((await runOperatorCli(f2.cliConfigPath, "status")).stdout.trim()) as Web2UpgradeOfflineStatus;
  assert.equal(f2Status.state, "rolling_back");
  assert.equal(f2Status.rollbackEffectsApplied, false);

  // Forward retry clears zero-effect rollback and completes cleanly!
  const f2Forward = await runOperatorCli(f2.cliConfigPath, "upgrade");
  assert.equal(f2Forward.exitCode, 0, f2Forward.stderr);
  assert.equal((JSON.parse(f2Forward.stdout.trim()) as Web2StatePreservingUpgradeOutcome).generation, 2);

  // Now prove partially applied rollback (rollbackEffectsApplied=true) STILL blocks forward retry
  // and lets rollback retry finish restoring gen-1!
  const f3 = await createDisposableInstallationFixture(t);
  const f3St = await f3.docker.readState();
  f3St.injectRefusalNoEffect = "start";
  await f3.docker.writeState(f3St);
  const f3JournalPath = join(f3.dirs.plan, "web2-upgrade-journal.json");
  const f3Journal = (await assertInjectedDockerFailureReached({
    label: "s4-partD-f3-start-refusal",
    result: await runOperatorCli(f3.cliConfigPath, "upgrade"),
    docker: f3.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath: f3JournalPath,
    expectedJournalPhase: "starting",
  }))!;
  await writeFile(
    f3JournalPath,
    JSON.stringify({
      ...f3Journal,
      phase: "rolling_back",
      rollbackFromPhase: "created",
      rollbackEffectsApplied: true,
    }) + "\n",
    { mode: 0o600 },
  );
  const f3ForwardRefused = await runOperatorCli(f3.cliConfigPath, "upgrade");
  assert.notEqual(f3ForwardRefused.exitCode, 0);
  assert.match(f3ForwardRefused.stderr, /web2_upgrade_rollback_in_progress/);

  const f3RollbackFinish = await runOperatorCli(f3.cliConfigPath, "rollback");
  assert.equal(f3RollbackFinish.exitCode, 0, f3RollbackFinish.stderr);
  assert.equal((JSON.parse(f3RollbackFinish.stdout.trim()) as { restoredGeneration: number }).restoredGeneration, 1);
  assert.equal(
    (await f3.docker.readState()).containers[0]?.Name,
    "/" + f3.priorPolicy.body.target.containers[0]!.name,
  );
  assert.equal((await f3.docker.readState()).containers[0]?.State.Running, true);

  // Part E: S4 racing start BETWEEN pre-write read-only inspect and removeUnstartedOrStoppedForRollback!
  // Rollback sees Status="created" on pre-write inspect, writes rolling_back(rollbackEffectsApplied=false),
  // then a racing start flips gen-2 to StartedAt!=empty before removal. Rollback must refuse with ZERO
  // container removals, revert web2-upgrade-journal.json back to "created", and leave exact forward recovery viable!
  const f4 = await setupRaceFixture(t);
  const f4JournalPath = join(f4.dirs.plan, "web2-upgrade-journal.json");
  const f4Before = await readPrivateJSON<Web2UpgradeJournal>(f4JournalPath);
  await writeFile(f4JournalPath, JSON.stringify({ ...f4Before, phase: "created" }) + "\n", { mode: 0o600 });
  const f4St = await f4.docker.readState();
  const f4RmBefore = f4St.counts.rm;
  f4St.injectRaceStartAfterNextInspect = f4.successorPolicy.body.target.containers[0]!.name;
  await f4.docker.writeState(f4St);

  const racedRollback = await runOperatorCli(f4.cliConfigPath, "rollback");
  assert.notEqual(racedRollback.exitCode, 0);
  assert.match(racedRollback.stderr, /web2_upgrade_rollback_successor_already_started/);
  assert.equal((await f4.docker.readState()).counts.rm, f4RmBefore);
  assert.equal((await readPrivateJSON<Web2UpgradeJournal>(f4JournalPath)).phase, "created");

  const racedForward = await runOperatorCli(f4.cliConfigPath, "upgrade");
  assert.equal(racedForward.exitCode, 0, racedForward.stderr);
  assert.equal((JSON.parse(racedForward.stdout.trim()) as Web2StatePreservingUpgradeOutcome).generation, 2);

  // Part F (L2): lost create reply (journal at "creating", no resource evidence),
  // then verified signed successor starts outside the upgrade, initializes D1, stops,
  // and receipt is removed. Rollback must refuse with ZERO file/container changes,
  // and exact forward retry must recover without manual cleanup and serve HTTPS!
  const f5 = await createDisposableInstallationFixture(t);
  const f5St = await f5.docker.readState();
  f5St.injectLostReply = "create";
  await f5.docker.writeState(f5St);
  const f5JournalPath = join(f5.dirs.plan, "web2-upgrade-journal.json");
  await assertInjectedDockerFailureReached({
    label: "s4-partF-f5-lost-create",
    result: await runOperatorCli(f5.cliConfigPath, "upgrade"),
    docker: f5.docker,
    injectedField: "injectLostReply",
    journalPath: f5JournalPath,
    expectedJournalPhase: "creating",
  });
  const f5Gen2Id = (await f5.docker.readState()).containers[0]!.Id;
  await execFileAsync(f5.docker.docker, ["container", "start", f5Gen2Id]);
  await waitForUpstreamReady(f5.upstreamPort, f5.upstreamCa, f5.upstreamServerName, f5.originHost, 60_000);
  await execFileAsync(f5.docker.docker, ["container", "stop", "--time", "30", f5Gen2Id]);
  await rm(join(f5.dirs.readiness, "web2-initialize-receipt.json"), { force: true });

  const f5SnapDirs = async () => ({
    plan: await hashTree(f5.dirs.plan),
    admission: await hashTree(f5.dirs.admission),
    maintenance: await hashTree(f5.dirs.maintenance),
    resources: await hashTree(f5.dirs.resources),
    database: await hashTree(f5.dirs.database),
    objects: await hashTree(f5.dirs.objects),
    readiness: await hashTree(f5.dirs.readiness),
  });
  const f5SnapDocker = async () => {
    const st = await f5.docker.readState();
    return {
      counts: structuredClone(st.counts),
      containers: st.containers.map((c) => ({
        Id: c.Id,
        Name: c.Name,
        Status: c.State.Status,
        Running: c.State.Running,
        Pid: c.State.Pid,
        StartedAt: c.State.StartedAt,
      })),
    };
  };
  const f5BeforeFiles = await f5SnapDirs();
  const f5BeforeDocker = await f5SnapDocker();
  const f5Rb = await runOperatorCli(f5.cliConfigPath, "rollback");
  assert.notEqual(f5Rb.exitCode, 0);
  assert.match(f5Rb.stderr, /web2_upgrade_rollback_successor_already_started/);
  assert.deepEqual(await f5SnapDirs(), f5BeforeFiles);
  assert.deepEqual(await f5SnapDocker(), f5BeforeDocker);
  assert.equal((await readPrivateJSON<Web2UpgradeJournal>(f5JournalPath)).phase, "creating");

  const f5Forward = await runOperatorCli(f5.cliConfigPath, "upgrade");
  assert.equal(f5Forward.exitCode, 0, f5Forward.stderr);
  const f5Outcome = JSON.parse(f5Forward.stdout.trim()) as Web2StatePreservingUpgradeOutcome;
  assert.equal(f5Outcome.generation, 2);
  const f5Receipt = await readPrivateJSON<{ upgradeDigest: string; generation: number }>(
    join(f5.dirs.readiness, "web2-initialize-receipt.json"),
  );
  assert.equal(f5Receipt.upgradeDigest, f5Outcome.upgradeDigest);
  assert.equal(f5Receipt.generation, 2);
  await assert.rejects(() => lstat(f5JournalPath));
  await assert.rejects(() => lstat(join(f5.dirs.maintenance, "maintenance-guard.json")));
  assert(await lstat(join(f5.dirs.plan, "web2-upgrade-completed.json")));
  const f5ReadyClient = await httpsCall({
    port: f5.upstreamPort,
    ca: f5.upstreamCa,
    serverName: f5.upstreamServerName,
    host: f5.originHost,
    path: "/.well-known/pirate-client.json",
  });
  assert.equal(f5ReadyClient.status, 200);
  assert.deepEqual(
    (JSON.parse(f5ReadyClient.body.toString("utf8")) as { mirrors: string[] }).mirrors,
    [QUALIFIED_MIRROR_CID],
  );
});

async function setupRaceFixture(t: TestContext) {
  const f = await createDisposableInstallationFixture(t);
  const st = await f.docker.readState();
  st.injectRefusalNoEffect = "start";
  await f.docker.writeState(st);
  await assertInjectedDockerFailureReached({
    label: "setupRaceFixture-start-refusal",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath: join(f.dirs.plan, "web2-upgrade-journal.json"),
    expectedJournalPhase: "starting",
  });
  return f;
}

test("installed control service resumes gen-1 before upgrade, refuses in-progress/stale/mismatched bindings, and restores public ingress and gen-2 state across shutdown and repeat restarts", async (t) => {
  const f = await createDisposableInstallationFixture(t);
  const wizardDir = join(f.root, "control-wizard");
  const nonceDir = join(f.root, "control-nonces");
  await mkdir(wizardDir, { recursive: true, mode: 0o700 });
  await mkdir(nonceDir, { recursive: true, mode: 0o700 });

  // Retain normal gen-1 web2-binding-intent.json, web2-bound-runtime.json, and
  // web2-start-intent.json (matching gen-1 graphFor without optional publishing wrapper).
  const gen1GraphForBinder: NativeGraph = {
    ...structuredClone(f.priorPolicy.body.graph),
    directoryRuntimeBinding: JSON.stringify(f.gen1OriginalPlanBody.draft.deployment),
    applicationBindings: [
      ...structuredClone(f.priorPolicy.body.graph.applicationBindings),
      { name: "COMMUNITY_NAME", text: f.gen1OriginalPlanBody.draft.name },
      { name: "PLAN_ID", text: f.gen1OriginalPlanBody.draft.deployment.planId },
    ],
  };
  const gen1BoundReleaseBody: FullRelease = {
    ...structuredClone(f.gen1Bootstrap.body),
    schema: "pirate.complete-linux-web2-release/1",
    graph: gen1GraphForBinder,
    requiredRoles: gen1GraphForBinder.requiredRoles,
  };
  const signedGen1BoundRelease = signRecord(gen1BoundReleaseBody, f.trust, f.signingKey);
  const signedGen1BoundAppRelease = signRecord(
    web2ApplicationReleaseBody(gen1BoundReleaseBody),
    f.trust,
    f.signingKey,
  );
  const gen1BindingIntent = {
    schema: "pirate.web2-runtime-binding-intent/1",
    bootstrapDigest: canonicalDigest(f.gen1Bootstrap),
    policyDigest: canonicalDigest(f.priorPolicy),
    draft: f.gen1OriginalPlanBody.draft,
    release: gen1BoundReleaseBody,
    admission: f.signedGen1Admission.body,
  };
  await writeFile(
    join(f.dirs.plan, "web2-binding-intent.json"),
    JSON.stringify(gen1BindingIntent) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    join(f.dirs.plan, "web2-bound-runtime.json"),
    JSON.stringify({
      schema: "pirate.web2-bound-runtime/1",
      intent: gen1BindingIntent,
      release: signedGen1BoundRelease,
      applicationRelease: signedGen1BoundAppRelease,
      admission: f.signedGen1Admission,
    }) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    f.priorPolicy.body.currentAdmissionFile,
    JSON.stringify(f.signedGen1Admission) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    join(f.dirs.plan, "web2-start-intent.json"),
    JSON.stringify({
      planId: f.gen1OriginalPlanBody.planId,
      planDigest: canonicalDigest(f.gen1OriginalPlanBody),
      targetDigest: f.gen1TargetDigest,
      installationId: f.installationId,
    }) + "\n",
    { mode: 0o600 },
  );
  // Save gen-1 launch with retainWeb2Record JSON serialization so gen-1 retain() passes,
  // while keeping WEB2_PUBLISHING_ACTIVATION_JSON on disk for upgrade continuity.
  const savedGen1LaunchWithActivation = await readFile(join(f.dirs.plan, "web2-launch.json"), "utf8");
  await writeFile(
    join(f.dirs.plan, "web2-launch.json"),
    JSON.stringify({
      schema: "pirate.linux-web2-launch/1",
      release: signedGen1BoundRelease,
      applicationRelease: signedGen1BoundAppRelease,
      trust: f.trust,
      currentAdmissionFile: f.priorPolicy.body.currentAdmissionFile,
      minimumGeneration: 1,
      privateRuntimeDirectory: f.dirs.runtime,
      maintenanceDirectory: f.dirs.maintenance,
    }) + "\n",
    { mode: 0o600 },
  );

  // Helper that boots an actual foreground control service (lease + createWeb2BootstrapInstallation
  // + startPairedOperator with beforeListen: resumeOriginal), matching web2-service.ts!
  const startControlService = async (
    bootstrapRec: SignedRecord<Web2BootstrapRelease>,
    policyRec: SignedRecord<Web2RuntimeBindingPolicy>,
    nowFn: () => number = Date.now,
  ) => {
    const control = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    const installation = await createWeb2BootstrapInstallation(
      {
        bootstrap: bootstrapRec,
        trust: f.trust,
        policy: policyRec,
        lease: control.lease,
        chain: f.chain,
        now: nowFn,
        signRelease: async () => {
          throw new Error("unexpected_sign_on_service_restart");
        },
        signApplicationRelease: async () => {
          throw new Error("unexpected_sign_on_service_restart");
        },
        signAdmission: async () => {
          throw new Error("unexpected_sign_on_service_restart");
        },
        signProfile: async () => {
          throw new Error("unexpected_sign_on_service_restart");
        },
      },
      wizardDir,
    );
    const frontPort = await reserveLoopbackPort();
    const innerPort = await reserveLoopbackPort();
    try {
      const paired = await startPairedOperator({
        installationId: f.installationId,
        frontPort,
        innerPort,
        setup: "linux-web2",
        pairingSecret: randomBytes(32),
        pairingNonceDirectory: nonceDir,
        assertHeld: () => control.lease.assertHeld(),
        beforeListen: () => installation.resumeOriginal(),
        createRuntime: async () => {
          const srv = createHttpServer((_req, res) => {
            res.writeHead(200).end("ok");
          });
          return {
            server: srv,
            listen: (port: number) =>
              new Promise<void>((resolve, reject) => {
                srv.once("error", reject);
                srv.listen(port, "127.0.0.1", () => resolve());
              }),
            close: () =>
              new Promise<void>((resolve) => {
                srv.closeAllConnections();
                srv.close(() => resolve());
              }),
          };
        },
      });
      return {
        async shutdown() {
          await installation.shutdownService();
          await paired.close(() => installation.port.close());
          await control.closeControl();
        },
      };
    } catch (error) {
      await installation.shutdownService().catch(() => {});
      await control.closeControl().catch(() => {});
      throw error;
    }
  };

  const verifyThroughPublicIngress = async (expectedMirrors: string[]) => {
    const ext = "https://jazleeuw.eth.limo";
    const clientRes = await httpsCall({
      port: f.ingress.httpsPort,
      ca: f.ingressCa,
      serverName: f.originHost,
      host: f.originHost,
      path: "/.well-known/pirate-client.json",
      headers: { origin: ext },
    });
    assert.equal(clientRes.status, 200);
    assert.equal(clientRes.headers["access-control-allow-origin"], "*");
    assert.equal(clientRes.headers["access-control-allow-credentials"], undefined);
    const clientBody = JSON.parse(clientRes.body.toString("utf8")) as {
      canonicalOrigin: string;
      communityId: string;
      mirrors: string[];
    };
    assert.equal(clientBody.canonicalOrigin, f.origin);
    assert.equal(clientBody.communityId, f.input.config.communityId);
    assert.deepEqual(clientBody.mirrors, expectedMirrors);

    const feedRes = await httpsCall({
      port: f.ingress.httpsPort,
      ca: f.ingressCa,
      serverName: f.originHost,
      host: f.originHost,
      path: "/api/feed",
      headers: { origin: ext },
    });
    assert.equal(feedRes.status, 200);
    assert.equal(feedRes.headers["access-control-allow-origin"], "*");
    assert.equal(
      (JSON.parse(feedRes.body.toString("utf8")) as { posts: Array<{ manifest: { postId: string } }> })
        .posts[0]?.manifest.postId,
      f.postId,
    );

    const proofRes = await httpsCall({
      port: f.ingress.httpsPort,
      ca: f.ingressCa,
      serverName: f.originHost,
      host: f.originHost,
      path: `/api/public/posts/${f.postId}/proof`,
      headers: { origin: ext },
    });
    assert.equal(proofRes.status, 200);
    assert.equal(proofRes.headers["access-control-allow-origin"], "*");

    for (const [start, end] of [
      [0, 1023],
      [1024, 2047],
      [0, 4095],
    ] as const) {
      const aRes = await httpsCall({
        port: f.ingress.httpsPort,
        ca: f.ingressCa,
        serverName: f.originHost,
        host: f.originHost,
        path: `/api/public/posts/${f.postId}/audio`,
        headers: { origin: ext, range: `bytes=${start}-${end}` },
      });
      assert.equal(aRes.status, 206);
      assert.equal(aRes.headers["access-control-allow-origin"], "*");
      assert.equal(aRes.headers["access-control-allow-credentials"], undefined);
      assert.deepEqual(new Uint8Array(aRes.body), f.audioBytes.subarray(start, end + 1));
    }

    const sessRes = await httpsCall({
      port: f.ingress.httpsPort,
      ca: f.ingressCa,
      serverName: f.originHost,
      host: f.originHost,
      path: "/api/session",
      headers: { cookie: f.sessionCookie, origin: ext },
    });
    assert.equal(sessRes.status, 200);
    assert.equal(sessRes.headers["access-control-allow-origin"], undefined);
    const sessJson = JSON.parse(sessRes.body.toString("utf8")) as {
      authenticated: boolean;
      authorId: string;
      mossAddress: string;
    };
    assert.equal(sessJson.authenticated, true);
    assert.equal(sessJson.authorId, f.gen1Session.authorId);
    assert.equal(sessJson.mossAddress, f.gen1Session.mossAddress);

    const profRes = await httpsCall({
      port: f.ingress.httpsPort,
      ca: f.ingressCa,
      serverName: f.originHost,
      host: f.originHost,
      path: "/api/profile/owner",
      headers: { cookie: f.sessionCookie },
    });
    assert.equal(profRes.status, 200);
    assert.equal(profRes.headers["access-control-allow-origin"], undefined);
    const profJson = JSON.parse(profRes.body.toString("utf8")) as {
      accountId: string;
      profile: { displayName: string };
    };
    assert.equal(profJson.accountId, f.gen1Profile.accountId);
    assert.equal(profJson.profile.displayName, f.gen1Profile.profile.displayName);
  };

  // 1. Gen-1 behavior preserved: control service boots, restores public ingress, serves gen-1 state, and shuts down cleanly!
  const gen1Svc = await startControlService(f.gen1Bootstrap, f.priorPolicy);
  await verifyThroughPublicIngress([]);
  await gen1Svc.shutdown();
  await assert.rejects(() =>
    httpsCall({
      port: f.ingress.httpsPort,
      ca: f.ingressCa,
      serverName: f.originHost,
      host: f.originHost,
      path: "/.well-known/pirate-client.json",
    }),
  );
  await assert.rejects(() => lstat(join(f.dirs.control, "active-web2-service.json")), /ENOENT/);

  // Restore full gen-1 launch (with publishing activation binding) before running upgrade.
  await writeFile(join(f.dirs.plan, "web2-launch.json"), savedGen1LaunchWithActivation, { mode: 0o600 });

  // 2. In-progress upgrade handling: pause upgrade before gen-2 start (journal present on disk).
  // Both gen-1 and gen-2 control services MUST fail closed with ZERO container starts and ZERO ingress!
  const stPause = await f.docker.readState();
  stPause.injectRefusalNoEffect = "start";
  await f.docker.writeState(stPause);
  await assertInjectedDockerFailureReached({
    label: "control-service-pause-before-start",
    result: await runOperatorCli(f.cliConfigPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath: join(f.dirs.plan, "web2-upgrade-journal.json"),
    expectedJournalPhase: "starting",
  });

  const startsWhileInProgress = (await f.docker.readState()).counts.start;
  await assert.rejects(
    () => startControlService(f.gen1Bootstrap, f.priorPolicy),
    /web2_upgrade_in_progress_control_service_refused/,
  );
  await assert.rejects(
    () => startControlService(f.gen2Bootstrap, f.successorPolicy),
    /web2_upgrade_in_progress_control_service_refused/,
  );
  assert.equal((await f.docker.readState()).counts.start, startsWhileInProgress);
  await assert.rejects(() =>
    httpsCall({
      port: f.ingress.httpsPort,
      ca: f.ingressCa,
      serverName: f.originHost,
      host: f.originHost,
      path: "/.well-known/pirate-client.json",
    }),
  );

  // Active rollback journal also fails closed with zero starts!
  const journalPath = join(f.dirs.plan, "web2-upgrade-journal.json");
  const savedJournal = await readFile(journalPath, "utf8");
  const parsedJournal = JSON.parse(savedJournal) as Web2UpgradeJournal;
  await writeFile(
    journalPath,
    JSON.stringify({ ...parsedJournal, phase: "rolling_back", rollbackFromPhase: "created", rollbackEffectsApplied: true }) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(
    () => startControlService(f.gen2Bootstrap, f.successorPolicy),
    /web2_upgrade_rollback_in_progress/,
  );
  assert.equal((await f.docker.readState()).counts.start, startsWhileInProgress);
  await writeFile(journalPath, savedJournal, { mode: 0o600 });

  // 3. Complete the upgrade cleanly to gen-2!
  const originalBefore = await readFile(join(f.dirs.plan, "web2-original.json"), "utf8");
  const activationBefore = await readFile(f.activationFile, "utf8");
  const completeRun = await runOperatorCli(f.cliConfigPath, "upgrade");
  assert.equal(completeRun.exitCode, 0, completeRun.stderr);
  const originalNativeAfterUpgrade = await readFile(join(f.dirs.plan, "web2-original-native.json"), "utf8");

  // 4. Stale and mismatched binding refusals AFTER completed upgrade (ZERO container starts / ingress!).
  const startsAfterUpgrade = (await f.docker.readState()).counts.start;
  await assert.rejects(
    () => startControlService(f.gen1Bootstrap, f.priorPolicy),
    /web2_service_stale_policy_after_upgrade/,
  );
  const wrongMirrorPolicy = signRecord(
    {
      ...structuredClone(f.successorPolicy.body),
      graph: {
        ...structuredClone(f.successorPolicy.body.graph),
        applicationBindings: f.successorPolicy.body.graph.applicationBindings.filter(
          (b) => b.name !== "COMMUNITY_MIRRORS_JSON",
        ),
      },
    },
    f.trust,
    f.signingKey,
  );
  await assert.rejects(
    () => startControlService(f.gen2Bootstrap, wrongMirrorPolicy),
    /web2_service_successor_binding_mismatch/,
  );
  // Exact matching gen-2 policy whose validity window has expired -> fails closed!
  await assert.rejects(
    () =>
      startControlService(
        f.gen2Bootstrap,
        f.successorPolicy,
        () => f.successorPolicy.body.expiresAt + 1000,
      ),
    /web2_binding_policy_expired/,
  );
  // Tampered web2-launch.json fails closed!
  const launchPath = join(f.dirs.plan, "web2-launch.json");
  const savedLaunch = await readFile(launchPath, "utf8");
  const tamperedLaunch = {
    ...(JSON.parse(savedLaunch) as Record<string, unknown>),
    upgradeDigest: "0".repeat(64),
  };
  await writeFile(launchPath, JSON.stringify(tamperedLaunch) + "\n", { mode: 0o600 });
  await assert.rejects(
    () => startControlService(f.gen2Bootstrap, f.successorPolicy),
    /web2_service_launch_policy_mismatch/,
  );
  await writeFile(launchPath, savedLaunch, { mode: 0o600 });
  // Missing completed receipt with web2-upgrade.json still present fails closed!
  const completedPath = join(f.dirs.plan, "web2-upgrade-completed.json");
  const savedCompleted = await readFile(completedPath, "utf8");
  await rm(completedPath);
  await assert.rejects(
    () => startControlService(f.gen2Bootstrap, f.successorPolicy),
    /web2_upgrade_state_incomplete/,
  );
  await writeFile(completedPath, savedCompleted, { mode: 0o600 });
  assert.equal((await f.docker.readState()).counts.start, startsAfterUpgrade);

  // 5. Stop gen-2 application container, then perform fresh control-service startup from normal
  //    installed gen-2 config -> restarts gen-2 container AND restores public TLS ingress!
  const gen2Id = (await f.docker.readState()).containers[0]!.Id;
  await execFileAsync(f.docker.docker, ["container", "stop", "--time", "30", gen2Id]);
  assert.equal((await f.docker.readState()).containers[0]!.State.Running, false);

  const gen2Svc1 = await startControlService(f.gen2Bootstrap, f.successorPolicy);
  const gen2AfterFirstStart = (await f.docker.readState()).containers[0]!;
  assert.equal(gen2AfterFirstStart.Id, gen2Id);
  assert.equal(gen2AfterFirstStart.State.Running, true);
  assert(gen2AfterFirstStart.State.Pid > 0);
  await verifyThroughPublicIngress([QUALIFIED_MIRROR_CID]);

  // Immutable gen-1 enrollment/original records remain byte-identical!
  assert.equal(await readFile(join(f.dirs.plan, "web2-original.json"), "utf8"), originalBefore);
  assert.equal(await readFile(join(f.dirs.plan, "web2-original-native.json"), "utf8"), originalNativeAfterUpgrade);
  assert.equal(await readFile(f.activationFile, "utf8"), activationBefore);

  // Clean shutdown stops public ingress and releases foreground control lease!
  await gen2Svc1.shutdown();
  await assert.rejects(() =>
    httpsCall({
      port: f.ingress.httpsPort,
      ca: f.ingressCa,
      serverName: f.originHost,
      host: f.originHost,
      path: "/.well-known/pirate-client.json",
    }),
  );
  await assert.rejects(() => lstat(join(f.dirs.control, "active-web2-service.json")), /ENOENT/);

  // 6. Repeat restart (control service restarted while gen-2 container is ALREADY running):
  //    restores public ingress cleanly without recreating or disrupting the running gen-2 container!
  const gen2Svc2 = await startControlService(f.gen2Bootstrap, f.successorPolicy);
  const gen2AfterRepeat = (await f.docker.readState()).containers[0]!;
  assert.equal(gen2AfterRepeat.Id, gen2Id);
  assert.equal(gen2AfterRepeat.State.Pid, gen2AfterFirstStart.State.Pid);
  assert.equal(gen2AfterRepeat.State.Running, true);
  await verifyThroughPublicIngress([QUALIFIED_MIRROR_CID]);
  await gen2Svc2.shutdown();
  await assert.rejects(() => lstat(join(f.dirs.control, "active-web2-service.json")), /ENOENT/);
});

test("service boot-entry promotion with crash/retry and custody checks, plus pre-stop predecessor baseline capture, empty-feed/missing-post/changed-bytes refusals, legitimate new posts, and legitimately empty communities", async (t) => {
  // --- Part A & B: Service boot-entry promotion, custody checks, crash/retry, and
  //     populated predecessor baseline capture with caller omitting expectedPostId ---
  const f = await createDisposableInstallationFixture(t);
  const serviceDir = join(f.root, "installed-service-boot");
  const serviceSecretsDir = join(serviceDir, "service-secrets");
  const serviceWizardDir = join(f.root, "boot-wizard");
  const serviceNonceDir = join(f.root, "boot-nonces");
  await mkdir(serviceSecretsDir, { recursive: true, mode: 0o700 });
  await chmod(serviceDir, 0o700);
  await mkdir(serviceWizardDir, { recursive: true, mode: 0o700 });
  await mkdir(serviceNonceDir, { recursive: true, mode: 0o700 });

  const frontPort = await reserveLoopbackPort();
  const innerPort = await reserveLoopbackPort();
  const serviceConfigPath = join(serviceDir, "web2-local-installation.json");
  const runtimeProfilePath = join(serviceDir, "web2-runtime-profile.json");
  const backendConfigPath = join(serviceSecretsDir, "backend.json");

  const {
    schema: _ds,
    name: _dn,
    origin: _do,
    planId: _dp,
    directoryProfile: _ddp,
    ...wizardDeployment
  } = f.deployment;
  const gen1RuntimeProfileObj = {
    schema: "pirate.linux-web2-runtime/1",
    installationId: f.installationId,
    backendConfigurationFile: join(f.dirs.gen1Release, "source/backend.ts"),
    wizardDirectory: serviceWizardDir,
    pairingNonceDirectory: serviceNonceDir,
    frontPort,
    innerPort,
  };
  const gen1LocalConfigObj = {
    schema: "pirate.web2-local-installation/1",
    release: f.gen1Bootstrap,
    trust: f.trust,
    runtimeProfileFile: runtimeProfilePath,
  };
  const gen1BackendConfigObj = {
    schema: "pirate.production-web2-bootstrap/1",
    installationId: f.installationId,
    controlDirectory: f.dirs.control,
    bootstrap: f.gen1Bootstrap,
    trust: f.trust,
    bindingPolicy: f.priorPolicy,
    keyAuthenticationFile: f.keyAuthenticationFile,
    keyAgent: { socket: f.keySocket, web2SigningDirectory: f.dirs.web2Signing },
    managedInputsFile: join(serviceSecretsDir, "managed-inputs.json"),
    managedInputsTrust: f.trust,
    rpcTransportUrl: f.hosted.proxyUrl,
    signingOrigin: f.origin,
    wizardDirectory: serviceWizardDir,
    media: { keyRef: "media-vault", keyGeneration: 1 },
    dns: { serverIpv4: "127.0.0.1" },
    canonicalIngress: { port: f.ingress.httpsPort, caFile: f.ingressTlsCertFile },
    wizard: {
      notice: "Test boot entry",
      deployment: wizardDeployment,
      configuration: {
        operatorPayments: f.input.config.operatorPayments,
        signingKeyId: f.input.config.feed.signingKeyId,
        policies: f.input.config.policies,
      },
      policy: f.policyDoc,
    },
  };
  const writeGen1BootEntry = async () => {
    await writeFile(runtimeProfilePath, JSON.stringify(gen1RuntimeProfileObj, null, 2) + "\n", { mode: 0o600 });
    await writeFile(serviceConfigPath, JSON.stringify(gen1LocalConfigObj, null, 2) + "\n", { mode: 0o600 });
    await writeFile(backendConfigPath, JSON.stringify(gen1BackendConfigObj, null, 2) + "\n", { mode: 0o600 });
  };
  await writeGen1BootEntry();

  // Before upgrade: the single operator boot selector resolves GEN-1!
  const preBootCmd = await resolveWeb2ServiceBootCommand(serviceConfigPath);
  assert.equal(preBootCmd.releaseRoot, f.dirs.gen1Release);
  assert.equal(preBootCmd.sourceHead, GEN1_SOURCE_HEAD);
  assert.equal(preBootCmd.node, join(f.dirs.gen1Release, "toolchain/node"));
  assert.equal(preBootCmd.argv[2], join(f.dirs.gen1Release, "source/deploy/linux/web2-service.ts"));
  assert.equal(preBootCmd.argv[3], serviceConfigPath);

  const sessionCookieFile = join(f.root, "boot-test-session.txt");
  await writeFile(sessionCookieFile, f.sessionCookie + "\n", { mode: 0o600 });
  const sessionSecretToken = f.sessionCookie.split("=")[1]!;

  // Notice: intentionally OMIT expectedPostId so pre-stop baseline capture binds the song!
  const bootUpgradeCfgPath = join(f.root, "upgrade-op-with-boot-entry.json");
  await f.writeCliConfig(
    {
      serviceConfigurationFile: serviceConfigPath,
      serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
      readback: {
        sessionCookieFile,
        expectedSessionAuthorId: f.gen1Session.authorId,
        expectedProfileDisplayName: "Harbor Steward",
        timeoutMs: 25_000,
      },
    },
    bootUpgradeCfgPath,
  );

  // Private custody negative controls MUST fail closed BEFORE stopping gen-1!
  const stopsBeforeNeg = (await f.docker.readState()).counts.stop;
  const bootJournalPath = join(f.dirs.plan, "web2-upgrade-journal.json");
  await chmod(serviceConfigPath, 0o644);
  await assertCliRefusal({
    label: "boot-entry-world-readable-refusal",
    result: await runOperatorCli(bootUpgradeCfgPath, "upgrade"),
    expectedErrorId: "backend_private_file_required",
    journalPath: bootJournalPath,
    expectedJournalPhase: null,
  });
  assert.equal((await f.docker.readState()).counts.stop, stopsBeforeNeg);
  await chmod(serviceConfigPath, 0o600);

  await writeFile(
    runtimeProfilePath,
    JSON.stringify({ ...gen1RuntimeProfileObj, backendConfigurationFile: "/tmp/foreign-backend.ts" }) + "\n",
    { mode: 0o600 },
  );
  const badProfileRes = await runOperatorCli(bootUpgradeCfgPath, "upgrade");
  assert.notEqual(badProfileRes.exitCode, 0);
  assert.match(badProfileRes.stderr, /web2_upgrade_service_boot_entry_mismatch/);
  assert.equal((await f.docker.readState()).counts.stop, stopsBeforeNeg);
  await writeFile(runtimeProfilePath, JSON.stringify(gen1RuntimeProfileObj, null, 2) + "\n", { mode: 0o600 });

  await writeFile(
    backendConfigPath,
    JSON.stringify({ ...gen1BackendConfigObj, signingOrigin: "https://privateKey.invalid" }) + "\n",
    { mode: 0o600 },
  );
  const embeddedKeyRes = await runOperatorCli(bootUpgradeCfgPath, "upgrade");
  assert.notEqual(embeddedKeyRes.exitCode, 0);
  assert.match(embeddedKeyRes.stderr, /production_issuer_private_key_refused/);
  assert.equal((await f.docker.readState()).counts.stop, stopsBeforeNeg);
  await writeFile(backendConfigPath, JSON.stringify(gen1BackendConfigObj, null, 2) + "\n", { mode: 0o600 });

  // Pause before "starting" (at "creating") -> persisted service boot entry MUST still point strictly to gen-1!
  const pauseSt = await f.docker.readState();
  pauseSt.injectRefusalNoEffect = "create";
  await f.docker.writeState(pauseSt);
  await assertInjectedDockerFailureReached({
    label: "boot-entry-pause-at-creating",
    result: await runOperatorCli(bootUpgradeCfgPath, "upgrade"),
    docker: f.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath: bootJournalPath,
    expectedJournalPhase: "creating",
  });
  assert.equal((await resolveWeb2ServiceBootCommand(serviceConfigPath)).releaseRoot, f.dirs.gen1Release);
  // Rollback leaves gen-1 boot entry untouched and gen-1 running!
  const rbBeforePromote = await runOperatorCli(bootUpgradeCfgPath, "rollback");
  assert.equal(rbBeforePromote.exitCode, 0, rbBeforePromote.stderr);
  assert.equal((await resolveWeb2ServiceBootCommand(serviceConfigPath)).releaseRoot, f.dirs.gen1Release);

  // Full forward upgrade promotes ALL 3 boot entry files automatically & captures predecessorBaseline!
  const promotedUpgradeRes = await runOperatorCli(bootUpgradeCfgPath, "upgrade");
  assert.equal(promotedUpgradeRes.exitCode, 0, promotedUpgradeRes.stderr);
  assert(!promotedUpgradeRes.stdout.includes(sessionSecretToken));
  const promotedOutcome = JSON.parse(promotedUpgradeRes.stdout.trim()) as Web2StatePreservingUpgradeOutcome;
  assert.equal(promotedOutcome.generation, 2);

  // Verify the SAME operator boot entry now resolves GEN-2 with ZERO scratch rewrites!
  const postBootCmd = await resolveWeb2ServiceBootCommand(serviceConfigPath);
  assert.equal(postBootCmd.releaseRoot, f.dirs.gen2Release);
  assert.equal(postBootCmd.sourceHead, GEN2_SOURCE_HEAD);
  assert.equal(postBootCmd.node, join(f.dirs.gen2Release, "toolchain/node"));
  assert.equal(postBootCmd.argv[2], join(f.dirs.gen2Release, "source/deploy/linux/web2-service.ts"));
  assert.equal(postBootCmd.argv[3], serviceConfigPath);
  const promotedBackendOnDisk = await readPrivateJSON<{
    bootstrap: SignedRecord<Web2BootstrapRelease>;
    bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
  }>(backendConfigPath, 16 * 1024 ** 2);
  assert.equal(canonicalDigest(promotedBackendOnDisk.bootstrap), canonicalDigest(f.gen2Bootstrap));
  assert.equal(canonicalDigest(promotedBackendOnDisk.bindingPolicy), canonicalDigest(f.successorPolicy));

  // Verify predecessorBaseline was bound in completed receipt (zero session secrets)!
  const completedRaw = await readFile(join(f.dirs.plan, "web2-upgrade-completed.json"), "utf8");
  assert(!completedRaw.includes(sessionSecretToken));
  const completedReceipt = JSON.parse(completedRaw) as CompletedWeb2UpgradeReceipt;
  assert.equal(completedReceipt.serviceConfigurationFile, serviceConfigPath);
  assert.equal(completedReceipt.predecessorBaseline?.emptyFeed, false);
  assert.equal(completedReceipt.predecessorBaseline?.samplePost?.postId, f.postId);
  assert.equal(completedReceipt.predecessorBaseline?.samplePost?.audioRange, "bytes=0-1023");
  assert.equal(completedReceipt.predecessorBaseline?.samplePost?.audioByteLength, 1024);
  assert.equal(
    completedReceipt.predecessorBaseline?.samplePost?.audioRangeSha256,
    hash(f.audioBytes.subarray(0, 1024)),
  );

  // Offline crash/retry at ALL 3 promotion file-write boundaries (unreachable RPC, no key agent)!
  const savedPromotedBackend = await readFile(backendConfigPath, "utf8");
  const savedPromotedProfile = await readFile(runtimeProfilePath, "utf8");
  const offlinePromotedCfgPath = join(f.root, "upgrade-op-offline-boot.json");
  await writeFile(
    offlinePromotedCfgPath,
    JSON.stringify({
      schema: "pirate.linux-web2-upgrade-operation/1",
      installationId: f.installationId,
      controlDirectory: f.dirs.control,
      trust: f.trust,
      priorPolicy: f.priorPolicy,
      successorBootstrap: f.gen2Bootstrap,
      successorPolicy: f.successorPolicy,
      controllerApproval: f.gen2Approval,
      rpcTransportUrl: "http://127.0.0.1:1/offline-unreachable",
      serviceConfigurationFile: serviceConfigPath,
      serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
      readback: { sessionCookieFile, timeoutMs: 15_000 },
    } satisfies Web2UpgradeOperationConfiguration) + "\n",
    { mode: 0o600 },
  );
  const synthCompletedJournal: Web2UpgradeJournal = {
    schema: "pirate.web2-state-preserving-upgrade-journal/1",
    phase: "completed",
    installationId: completedReceipt.installationId,
    durableScope: completedReceipt.durableScope,
    originalPlanDigest: completedReceipt.originalPlanDigest,
    originalNativeDigest: completedReceipt.originalDigest,
    previousGeneration: completedReceipt.previousGeneration,
    targetGeneration: completedReceipt.generation,
    previousReleaseSha256: completedReceipt.previousReleaseSha256,
    targetReleaseSha256: completedReceipt.releaseSha256,
    priorPolicyDigest: completedReceipt.priorPolicyDigest,
    successorPolicyDigest: completedReceipt.successorPolicyDigest,
    successorBootstrapDigest: completedReceipt.successorBootstrapDigest,
    controllerApprovalDigest: completedReceipt.controllerApprovalDigest,
    targetDigest: completedReceipt.targetDigest,
    serviceConfigurationFile: serviceConfigPath,
    serviceSpeechDigest: completedReceipt.serviceSpeechDigest,
    predecessorBaseline: completedReceipt.predecessorBaseline,
    upgradeDigest: completedReceipt.upgradeDigest,
  };
  const jPath = join(f.dirs.plan, "web2-upgrade-journal.json");

  // Crash boundary 1: completedPath written, NONE of the 3 boot files promoted yet.
  await writeGen1BootEntry();
  await writeFile(jPath, JSON.stringify(synthCompletedJournal) + "\n", { mode: 0o600 });
  const r1 = await runOperatorCli(offlinePromotedCfgPath, "upgrade");
  assert.equal(r1.exitCode, 0, r1.stderr);
  assert.deepEqual(JSON.parse(r1.stdout.trim()), promotedOutcome);
  assert.equal((await resolveWeb2ServiceBootCommand(serviceConfigPath)).releaseRoot, f.dirs.gen2Release);
  await assert.rejects(() => lstat(jPath), /ENOENT/);

  // Crash boundary 2: backend.json promoted, profile + local config still gen-1.
  await writeGen1BootEntry();
  await writeFile(backendConfigPath, savedPromotedBackend, { mode: 0o600 });
  await writeFile(jPath, JSON.stringify(synthCompletedJournal) + "\n", { mode: 0o600 });
  const r2 = await runOperatorCli(offlinePromotedCfgPath, "upgrade");
  assert.equal(r2.exitCode, 0, r2.stderr);
  assert.equal((await resolveWeb2ServiceBootCommand(serviceConfigPath)).releaseRoot, f.dirs.gen2Release);
  await assert.rejects(() => lstat(jPath), /ENOENT/);

  // Crash boundary 3: backend.json + profile promoted, web2-local-installation.json still gen-1.
  await writeGen1BootEntry();
  await writeFile(backendConfigPath, savedPromotedBackend, { mode: 0o600 });
  await writeFile(runtimeProfilePath, savedPromotedProfile, { mode: 0o600 });
  await writeFile(jPath, JSON.stringify(synthCompletedJournal) + "\n", { mode: 0o600 });
  const r3 = await runOperatorCli(offlinePromotedCfgPath, "upgrade");
  assert.equal(r3.exitCode, 0, r3.stderr);
  assert.equal((await resolveWeb2ServiceBootCommand(serviceConfigPath)).releaseRoot, f.dirs.gen2Release);
  await assert.rejects(() => lstat(jPath), /ENOENT/);

  // --- Part C: Negative — post-upgrade EMPTY FEED when gen-1 had a song (expectedPostId OMITTED!) ---
  const fEmptyFail = await createDisposableInstallationFixture(t);
  const fEmptyCfg = join(fEmptyFail.root, "upgrade-omit-postid.json");
  await fEmptyFail.writeCliConfig({ readback: { timeoutMs: 3_500 } }, fEmptyCfg);
  const stEF = await fEmptyFail.docker.readState();
  stEF.injectRefusalNoEffect = "start";
  await fEmptyFail.docker.writeState(stEF);
  const efJournal = (await assertInjectedDockerFailureReached({
    label: "baseline-empty-feed-pause-before-start",
    result: await runOperatorCli(fEmptyCfg, "upgrade"),
    docker: fEmptyFail.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath: join(fEmptyFail.dirs.plan, "web2-upgrade-journal.json"),
    expectedJournalPhase: "starting",
  }))!;
  assert.equal(efJournal.predecessorBaseline?.emptyFeed, false);
  assert.equal(efJournal.predecessorBaseline?.samplePost?.postId, fEmptyFail.postId);

  // Wipe post rows from persisted D1 while gen-2 is stopped at "created".
  {
    const mfWipe = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('wipe'); } }",
      compatibilityDate: "2026-08-06",
      d1Databases: { DB: `database-${fEmptyFail.durableScope}` },
      d1Persist: fEmptyFail.dirs.database,
    });
    try {
      const db = await mfWipe.getD1Database("DB");
      await db.batch([
        db.prepare("DELETE FROM publication_catalog_obligations"),
        db.prepare("DELETE FROM publication_jobs"),
        db.prepare("DELETE FROM media_submissions"),
      ]);
    } finally {
      await mfWipe.dispose();
    }
  }
  const emptyFeedFailRes = await runOperatorCli(fEmptyCfg, "upgrade");
  assert.notEqual(emptyFeedFailRes.exitCode, 0);
  assert.match(emptyFeedFailRes.stderr, /web2_upgrade_readback_baseline_post_missing/);
  await assert.rejects(() => lstat(join(fEmptyFail.dirs.plan, "web2-upgrade-completed.json")), /ENOENT/);

  // --- Part D, E, F: Missing baseline post (non-empty feed with different post),
  //     changed audio bytes (1 byte flipped), and legitimate new post alongside baseline ---
  const fMut = await createDisposableInstallationFixture(t);
  const fMutCfg = join(fMut.root, "upgrade-mut-omit-postid.json");
  await fMut.writeCliConfig({ readback: { timeoutMs: 3_500 } }, fMutCfg);
  const stMut = await fMut.docker.readState();
  stMut.injectRefusalNoEffect = "start";
  await fMut.docker.writeState(stMut);
  await assertInjectedDockerFailureReached({
    label: "baseline-mut-pause-before-start",
    result: await runOperatorCli(fMutCfg, "upgrade"),
    docker: fMut.docker,
    injectedField: "injectRefusalNoEffect",
    journalPath: join(fMut.dirs.plan, "web2-upgrade-journal.json"),
    expectedJournalPhase: "starting",
  });

  // Helper to publish a second legitimate post on-chain and insert it into D1.
  const secondPostId = hashText("upgrade-fixture-second-legit-post-4") as Hex;
  const secondAudioBytes = new Uint8Array(4096);
  for (let i = 0; i < secondAudioBytes.length; i++) secondAudioBytes[i] = (i * 19 + 7) & 0xff;
  const secondAudioPin = await preparePin(secondAudioBytes, "audio/mpeg");
  fMut.hosted.pins.set(secondAudioPin.uri, secondAudioBytes);
  const secondLyricsObj = createLyrics(
    {
      chainId: 6343,
      postsContract: fMut.input.config.postsContract,
      communityId: fMut.input.config.communityId,
      postId: secondPostId,
    },
    "Second legitimate song line",
    "en",
  );
  const secondLyricsBytes = new TextEncoder().encode(canonical(secondLyricsObj));
  const secondLyricsPin = await preparePin(secondLyricsBytes, "application/json");
  fMut.hosted.pins.set(secondLyricsPin.uri, secondLyricsBytes);
  const secondResId = hashText("upgrade-fixture-second-res") as Hex;
  const secondRecId = hashText("upgrade-fixture-second-rec") as Hex;
  const secondIntentJson = canonical({
    communityId: fMut.input.config.communityId,
    postId: secondPostId,
    reservationId: secondResId,
    recordingId: secondRecId,
  });
  const secondIntentSha256 = hashText(secondIntentJson) as Hex;
  const secondManifest = validatePost({
    schema: "pirate.community-post/4" as const,
    chainId: 6343 as const,
    postsContract: fMut.input.config.postsContract,
    communityId: fMut.input.config.communityId,
    postId: secondPostId,
    authorId: fMut.gen1Session.authorId,
    kind: "song" as const,
    revision: 1,
    configurationRevision: fMut.input.config.configurationRevision,
    publishedAt: fMut.hosted.state.clock + 10,
    title: "Legitimate New Song",
    language: "en",
    rating: "general" as const,
    media: [
      {
        role: "audio" as const,
        uri: secondAudioPin.uri,
        sha256: secondAudioPin.sha256,
        byteLength: secondAudioBytes.byteLength,
        mediaType: "audio/mpeg" as const,
      },
      {
        role: "lyrics" as const,
        uri: secondLyricsPin.uri,
        sha256: secondLyricsPin.sha256,
        byteLength: secondLyricsBytes.byteLength,
        mediaType: "application/json" as const,
      },
    ],
    admission: {
      policyVersion: CATALOG_OWNER_POLICY_VERSION,
      policySha256: CATALOG_OWNER_POLICY_HASH,
      decision: "publish" as const,
      rating: "general" as const,
      coverDisplayed: false,
      evidenceSha256: hashText("upgrade-fixture-second-ev") as Hex,
      automatedContent: "deferred" as const,
      declarationSource: "operator_declared" as const,
    },
    registration: ABSENT_REGISTRATION,
    terms: { revision: 1, allowsDerivatives: false },
    recognition: {
      namespace: fMut.input.config.policies.recognition!.namespace,
      profileSha256: fMut.input.config.policies.recognition!.sha256,
      intentSha256: secondIntentSha256,
      reservationId: secondResId,
      recordingId: secondRecId,
    },
  });
  const secondManifestBytes = new TextEncoder().encode(canonical(secondManifest));
  const secondManifestPin = await preparePin(secondManifestBytes, "application/json");
  fMut.hosted.pins.set(secondManifestPin.uri, secondManifestBytes);
  const secondTxHash = await fMut.publisherWallet.sendTransaction({
    to: fMut.input.config.postsContract,
    data: encodeFunctionData({
      abi: postsAbi,
      functionName: "publishRevision",
      args: [
        fMut.input.config.communityId,
        secondPostId,
        0n,
        BigInt(fMut.input.config.configurationRevision),
        fMut.gen1Session.authorId,
        0,
        secondManifestPin.sha256,
        secondManifestPin.uri,
      ],
    }),
  });
  await fMut.hosted.mine();

  // Part E: Changed audio bytes relative to the bound pre-stop baseline MUST fail closed
  // with web2_upgrade_readback_audio_digest_mismatch (without writing completed receipt)!
  const mutJournalPath = join(fMut.dirs.plan, "web2-upgrade-journal.json");
  const savedMutJournalRaw = await readFile(mutJournalPath, "utf8");
  const savedMutJournal = JSON.parse(savedMutJournalRaw) as Web2UpgradeJournal;
  assert(savedMutJournal.predecessorBaseline?.samplePost);
  const flippedSha =
    (savedMutJournal.predecessorBaseline.samplePost.audioRangeSha256.startsWith("0")
      ? "1"
      : "0") +
    savedMutJournal.predecessorBaseline.samplePost.audioRangeSha256.slice(1);
  await writeFile(
    mutJournalPath,
    JSON.stringify({
      ...savedMutJournal,
      predecessorBaseline: {
        ...savedMutJournal.predecessorBaseline,
        samplePost: {
          ...savedMutJournal.predecessorBaseline.samplePost,
          audioRangeSha256: flippedSha,
        },
      },
    }) + "\n",
    { mode: 0o600 },
  );
  const changedBytesRes = await runOperatorCli(fMutCfg, "upgrade");
  assert.notEqual(changedBytesRes.exitCode, 0);
  assert.match(changedBytesRes.stderr, /web2_upgrade_readback_audio_digest_mismatch/);
  await assert.rejects(() => lstat(join(fMut.dirs.plan, "web2-upgrade-completed.json")), /ENOENT/);
  // Restore exact bound baseline journal for Parts D & F.
  await writeFile(mutJournalPath, savedMutJournalRaw, { mode: 0o600 });

  // Stop gen-2 cleanly before mutating D1 for Part D (missing baseline post while feed is non-empty)!
  const mutGen2Id = (await fMut.docker.readState()).containers[0]!.Id;
  await execFileAsync(fMut.docker.docker, ["container", "stop", "--time", "30", mutGen2Id]);

  // Part D: Insert secondPostId AND hide baseline postId from D1
  // so /api/feed returns 1 post (NOT empty!) while baseline postId is missing!
  let savedSubRow: Record<string, unknown> | undefined;
  let savedJobRow: Record<string, unknown> | undefined;
  let savedObRow: Record<string, unknown> | undefined;
  {
    const mfSwap = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('swap'); } }",
      compatibilityDate: "2026-08-06",
      d1Databases: { DB: `database-${fMut.durableScope}` },
      r2Buckets: { MEDIA: `objects-${fMut.durableScope}` },
      d1Persist: fMut.dirs.database,
      r2Persist: fMut.dirs.objects,
    });
    try {
      const db = await mfSwap.getD1Database("DB");
      const media = (await mfSwap.getR2Bucket("MEDIA")) as unknown as R2Bucket;
      await media.put("submissions/44444444-4444-4444-8444-444444444444/audio.mp3", secondAudioBytes, {
        httpMetadata: { contentType: "audio/mpeg" },
      });
      savedSubRow = (await db.prepare("SELECT * FROM media_submissions WHERE post_id=?").bind(fMut.postId).first()) as Record<string, unknown>;
      savedJobRow = (await db.prepare("SELECT * FROM publication_jobs WHERE submission_id=?").bind(savedSubRow.submission_id).first()) as Record<string, unknown>;
      savedObRow = (await db.prepare("SELECT * FROM publication_catalog_obligations WHERE job_id=?").bind(savedJobRow.job_id).first()) as Record<string, unknown>;
      const nowSec2 = fMut.hosted.state.clock + 10;
      await db.batch([
        db.prepare("DELETE FROM publication_catalog_obligations WHERE job_id=?").bind(savedJobRow.job_id),
        db.prepare("DELETE FROM publication_jobs WHERE job_id=?").bind(savedJobRow.job_id),
        db.prepare("DELETE FROM media_submissions WHERE submission_id=?").bind(savedSubRow.submission_id),
        db.prepare(
          `INSERT INTO media_submissions(
            submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
            metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
            object_key,upload_state,object_etag,created_at,sealed_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).bind(
          "44444444-4444-4444-8444-444444444444",
          fMut.gen1Profile.accountId,
          fMut.gen1Session.authorId,
          secondPostId,
          "idem-upgrade-fixture-2",
          hashText("req-upgrade-fixture-2"),
          JSON.stringify({
            title: secondManifest.title,
            language: secondManifest.language,
            rating: secondManifest.rating,
            lyricsText: secondLyricsObj.sourceText,
          }),
          fMut.ownerWallet,
          JSON.stringify({ mode: "owner_curated" }),
          secondAudioPin.sha256,
          secondAudioBytes.byteLength,
          "submissions/44444444-4444-4444-8444-444444444444/audio.mp3",
          "sealed",
          "etag-upgrade-fixture-2",
          nowSec2,
          nowSec2,
        ),
        db.prepare(
          `INSERT INTO publication_jobs(
            job_id,submission_id,input_hash,authority_json,phase,
            progress_json,revision,due_at,created_at,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        ).bind(
          "55555555-5555-4555-8555-555555555555",
          "44444444-4444-4444-8444-444444444444",
          hashText("job-input-upgrade-fixture-2"),
          JSON.stringify({ policy: { version: CATALOG_OWNER_POLICY_VERSION } }),
          "publication",
          JSON.stringify({ transactionHash: secondTxHash }),
          1,
          nowSec2,
          nowSec2,
          nowSec2,
        ),
        db.prepare(
          `INSERT INTO publication_catalog_obligations(
            job_id,intent_json,intent_sha256,reservation_id,state,posting_json,chain_receipt_json,promotion_receipt_json
          ) VALUES(?,?,?,?,?,?,?,?)`,
        ).bind(
          "55555555-5555-4555-8555-555555555555",
          secondIntentJson,
          secondIntentSha256,
          secondResId,
          "complete",
          JSON.stringify({ postId: secondPostId, transactionHash: secondTxHash }),
          JSON.stringify({ transactionHash: secondTxHash, status: "success" }),
          JSON.stringify({ promoted: true, reservationId: secondResId }),
        ),
        db.prepare(
          "UPDATE publication_jobs SET phase='published', updated_at=? WHERE job_id=?",
        ).bind(nowSec2, "55555555-5555-4555-8555-555555555555"),
      ]);
    } finally {
      await mfSwap.dispose();
    }
  }
  const missingBaselinePostRes = await runOperatorCli(fMutCfg, "upgrade");
  assert.notEqual(missingBaselinePostRes.exitCode, 0);
  assert.match(
    missingBaselinePostRes.stderr,
    /web2_upgrade_readback_(baseline_post_missing|proof_unavailable)/,
  );
  // Confirm /api/feed was genuinely non-empty (serving secondPostId) yet upgrade refused!
  const feedDuringMissingBaseline = JSON.parse(
    (
      await httpsCall({
        port: fMut.upstreamPort,
        ca: fMut.upstreamCa,
        serverName: fMut.upstreamServerName,
        host: fMut.originHost,
        path: "/api/feed",
      })
    ).body.toString("utf8"),
  ) as { posts: Array<{ manifest: { postId: string } }> };
  assert.equal(feedDuringMissingBaseline.posts.length, 1);
  assert.equal(feedDuringMissingBaseline.posts[0]?.manifest.postId, secondPostId);
  await assert.rejects(() => lstat(join(fMut.dirs.plan, "web2-upgrade-completed.json")), /ENOENT/);

  // Part F: Restore baseline postId alongside the newer legitimate secondPostId -> MUST SUCCEED
  // (verifies upgrade does NOT assume no legitimate new posts and needs no unbounded feed crawl)!
  await execFileAsync(fMut.docker.docker, ["container", "stop", "--time", "30", mutGen2Id]);
  {
    const mfRestore = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response('restore'); } }",
      compatibilityDate: "2026-08-06",
      d1Databases: { DB: `database-${fMut.durableScope}` },
      d1Persist: fMut.dirs.database,
    });
    try {
      const db = await mfRestore.getD1Database("DB");
      assert(savedSubRow && savedJobRow && savedObRow);
      await db.batch([
        db.prepare(
          `INSERT INTO media_submissions(
            submission_id,account_id,author_id,post_id,idempotency_key,request_hash,
            metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,
            object_key,upload_state,object_etag,created_at,sealed_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).bind(
          savedSubRow.submission_id,
          savedSubRow.account_id,
          savedSubRow.author_id,
          savedSubRow.post_id,
          savedSubRow.idempotency_key,
          savedSubRow.request_hash,
          savedSubRow.metadata_json,
          savedSubRow.captured_wallet,
          savedSubRow.creator_json,
          savedSubRow.audio_sha256,
          savedSubRow.audio_bytes,
          savedSubRow.object_key,
          savedSubRow.upload_state,
          savedSubRow.object_etag,
          savedSubRow.created_at,
          savedSubRow.sealed_at,
        ),
        db.prepare(
          `INSERT INTO publication_jobs(
            job_id,submission_id,input_hash,authority_json,phase,
            progress_json,revision,due_at,created_at,updated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?)`,
        ).bind(
          savedJobRow.job_id,
          savedJobRow.submission_id,
          savedJobRow.input_hash,
          savedJobRow.authority_json,
          "publication",
          savedJobRow.progress_json,
          savedJobRow.revision,
          savedJobRow.due_at,
          savedJobRow.created_at,
          savedJobRow.updated_at,
        ),
        db.prepare(
          `INSERT INTO publication_catalog_obligations(
            job_id,intent_json,intent_sha256,reservation_id,state,posting_json,chain_receipt_json,promotion_receipt_json
          ) VALUES(?,?,?,?,?,?,?,?)`,
        ).bind(
          savedObRow.job_id,
          savedObRow.intent_json,
          savedObRow.intent_sha256,
          savedObRow.reservation_id,
          savedObRow.state,
          savedObRow.posting_json,
          savedObRow.chain_receipt_json,
          savedObRow.promotion_receipt_json,
        ),
        db.prepare(
          "UPDATE publication_jobs SET phase='published', updated_at=? WHERE job_id=?",
        ).bind(savedJobRow.updated_at, savedJobRow.job_id),
      ]);
    } finally {
      await mfRestore.dispose();
    }
  }
  const withNewPostRes = await runOperatorCli(fMutCfg, "upgrade");
  assert.equal(withNewPostRes.exitCode, 0, withNewPostRes.stderr);
  assert.equal((JSON.parse(withNewPostRes.stdout.trim()) as Web2StatePreservingUpgradeOutcome).generation, 2);

  // --- Part G: Positive — LEGITIMATELY EMPTY community upgrades cleanly with expectedPostId omitted! ---
  const fLegitEmpty = await createDisposableInstallationFixture(t, { seedPost: false });
  const legitEmptyRes = await runOperatorCli(fLegitEmpty.cliConfigPath, "upgrade");
  assert.equal(legitEmptyRes.exitCode, 0, legitEmptyRes.stderr);
  assert.equal((JSON.parse(legitEmptyRes.stdout.trim()) as Web2StatePreservingUpgradeOutcome).generation, 2);
  const legitEmptyReceipt = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
    join(fLegitEmpty.dirs.plan, "web2-upgrade-completed.json"),
  );
  assert.equal(legitEmptyReceipt.predecessorBaseline?.emptyFeed, true);
  assert.equal(legitEmptyReceipt.predecessorBaseline?.samplePost, undefined);
});

test("append-only b427d02b->privateDance (0022+0023) upgrade via installed CLI, Dance writes + R2 media, interrupted restore across every journal stage, successor preservation, and idempotent repeat restore", async (t) => {
  const f = await createDisposableInstallationFixture(t, {
    appendPrivateDance: true,
  });

  // Set up persisted single operator boot entry (mode 0700/0600) pointing at gen-1.
  const serviceBootDir = join(f.root, "installed-service-boot");
  const serviceSecretsDir = join(serviceBootDir, "service-secrets");
  const serviceWizardDir = join(f.root, "append-boot-wizard");
  const serviceNonceDir = join(f.root, "append-boot-nonces");
  await mkdir(serviceSecretsDir, { recursive: true, mode: 0o700 });
  await chmod(serviceBootDir, 0o700);
  await mkdir(serviceWizardDir, { recursive: true, mode: 0o700 });
  await mkdir(serviceNonceDir, { recursive: true, mode: 0o700 });
  const frontPort = await reserveLoopbackPort();
  const innerPort = await reserveLoopbackPort();
  const serviceConfigPath = join(serviceBootDir, "web2-local-installation.json");
  const runtimeProfilePath = join(serviceBootDir, "web2-runtime-profile.json");
  const backendConfigPath = join(serviceSecretsDir, "backend.json");
  const {
    schema: _ds,
    name: _dn,
    origin: _do,
    planId: _dp,
    directoryProfile: _ddp,
    ...wizardDeployment
  } = f.deployment;
  await writeFile(
    backendConfigPath,
    JSON.stringify(
      {
        schema: "pirate.production-web2-bootstrap/1",
        installationId: f.installationId,
        controlDirectory: f.dirs.control,
        bootstrap: f.gen1Bootstrap,
        trust: f.trust,
        bindingPolicy: f.priorPolicy,
        keyAuthenticationFile: f.keyAuthenticationFile,
        keyAgent: { socket: f.keySocket, web2SigningDirectory: f.dirs.web2Signing },
        managedInputsFile: join(serviceSecretsDir, "managed-inputs.json"),
        managedInputsTrust: f.trust,
        rpcTransportUrl: f.hosted.proxyUrl,
        signingOrigin: f.origin,
        wizardDirectory: serviceWizardDir,
        media: { keyRef: "media-vault", keyGeneration: 1 },
        dns: { serverIpv4: "127.0.0.1" },
        canonicalIngress: { port: f.ingress.httpsPort, caFile: f.ingressTlsCertFile },
        wizard: {
          notice: "Append test boot entry",
          deployment: wizardDeployment,
          configuration: {
            operatorPayments: f.input.config.operatorPayments,
            signingKeyId: f.input.config.feed.signingKeyId,
            policies: f.input.config.policies,
          },
          policy: f.policyDoc,
        },
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    runtimeProfilePath,
    JSON.stringify(
      {
        schema: "pirate.linux-web2-runtime/1",
        installationId: f.installationId,
        backendConfigurationFile: join(f.dirs.gen1Release, "source/backend.ts"),
        wizardDirectory: serviceWizardDir,
        pairingNonceDirectory: serviceNonceDir,
        frontPort,
        innerPort,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    serviceConfigPath,
    JSON.stringify(
      {
        schema: "pirate.web2-local-installation/1",
        release: f.gen1Bootstrap,
        trust: f.trust,
        runtimeProfileFile: runtimeProfilePath,
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );

  // Runtime-only session cookie file for private /api/session & /api/profile/owner checks.
  const sessionCookieFile = join(serviceBootDir, "session.cookie");
  await writeFile(sessionCookieFile, f.sessionCookie + "\n", { mode: 0o600 });

  // Fetch gen-1 audio range BEFORE upgrade so pre-upgrade audio digest is recorded & cached.
  const preAudio = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: `/api/public/posts/${f.postId}/audio`,
    headers: { range: "bytes=0-1023" },
  });
  assert.equal(preAudio.status, 206);
  const preAudioRange0Sha = hash(preAudio.body);

  const appendCliPath = await f.writeCliConfig(
    {
      serviceConfigurationFile: serviceConfigPath,
      serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
      readback: {
        sessionCookieFile,
        expectedSessionAuthorId: f.gen1Session.authorId,
        expectedProfileDisplayName: f.gen1Profile.profile.displayName,
        timeoutMs: 25_000,
      },
    },
    join(f.root, "append-upgrade-cli.json"),
  );

  // --- Part 0 (N1 finding): Omitting serviceConfigurationFile on web2-first-song/1
  //     without explicit allowHeadlessWithoutServiceBoot refuses pre-stop with ZERO effects! ---
  const missingBootCliPath = await f.writeCliConfig(
    {
      serviceConfigurationFile: undefined,
      allowHeadlessWithoutServiceBoot: undefined,
    },
    join(f.root, "missing-boot-cli.json"),
  );
  const countsBeforeN1 = (await f.docker.readState()).counts;
  const n1Res = await runOperatorCli(missingBootCliPath, "upgrade");
  assert.notEqual(n1Res.exitCode, 0);
  assert.match(n1Res.stderr, /web2_upgrade_service_boot_entry_required/);
  assert.deepEqual((await f.docker.readState()).counts, countsBeforeN1);
  await assert.rejects(
    () => lstat(join(f.dirs.plan, "web2-upgrade-journal.json")),
    /ENOENT/,
  );

  // Seed legacy pre-compression ingress.Caddyfile (as written by b427d02b) so
  // upgrade promotion, pre-migration backup custody, and restore-backup byte-for-byte
  // restoration are all proven on the append-only upgrade path.
  const appendIngressConfigPath = f.priorPolicy.body.ingress.configurationFile;
  const expectedAppendSuccessorIngress = renderPublicIngress(
    f.successorPolicy.body.ingress,
  );
  const legacyAppendGen1Ingress = expectedAppendSuccessorIngress.replace(
    "  @compressible {\n    not path /api/public/posts/*/audio\n    not header Range *\n  }\n  handle {\n    encode @compressible zstd gzip\n",
    "  handle {\n",
  );
  assert.notEqual(legacyAppendGen1Ingress, expectedAppendSuccessorIngress);
  await writeFile(appendIngressConfigPath, legacyAppendGen1Ingress, {
    mode: 0o600,
  });

  // --- Part A0: Interrupt append-only upgrade DURING backing_up leaving a stale
  //     .staging-* directory -> rollback cleans stale staging and restarts untouched gen-1;
  //     then interrupt DURING backing_up again and prove forward retry cleans stale staging! ---
  const backupsDir = join(f.dirs.maintenance, "backups");
  {
    const ctrl = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try {
      await assert.rejects(
        () =>
          executeWeb2StatePreservingUpgrade({
            lease: ctrl.lease,
            trust: f.trust,
            chain: f.chain,
            now: Date.now,
            priorPolicy: f.priorPolicy,
            successorBootstrap: f.gen2Bootstrap,
            successorPolicy: f.successorPolicy,
            controllerApproval: f.gen2Approval,
            serviceConfigurationFile: serviceConfigPath,
            serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
            readback: {
              sessionCookieFile,
              expectedSessionAuthorId: f.gen1Session.authorId,
              expectedProfileDisplayName: f.gen1Profile.profile.displayName,
              timeoutMs: 25_000,
            },
            onPhasePersisted: async (phase) => {
              if (phase === "backing_up") {
                await mkdir(join(backupsDir, ".staging-killed-backing-up-1"), {
                  recursive: true,
                  mode: 0o700,
                });
                throw new Error("injected_crash_during_backing_up");
              }
            },
            signRelease: async (body) => signRecord(body, f.trust, f.signingKey),
            signApplicationRelease: async (body) =>
              signRecord(body, f.trust, f.signingKey),
            signAdmission: async (body) => signRecord(body, f.trust, f.signingKey),
            signProfile: async (body) => signRecord(body, f.trust, f.signingKey),
          }),
        /injected_crash_during_backing_up/,
      );
    } finally {
      await ctrl.closeControl();
    }
  }
  await lstat(join(backupsDir, ".staging-killed-backing-up-1"));
  const rbFromBackingUp = await runOperatorCli(appendCliPath, "rollback");
  assert.equal(rbFromBackingUp.exitCode, 0, rbFromBackingUp.stderr);
  assert.equal(JSON.parse(rbFromBackingUp.stdout.trim()).rolledBack, true);
  await assert.rejects(
    () => lstat(join(backupsDir, ".staging-killed-backing-up-1")),
    /ENOENT/,
  );

  // Interrupt during backing_up again leaving a stale .staging-* dir matching the backup name,
  // then advance via forward retry to backed_up and verify stale staging was cleaned!
  let staleForwardStagingDir = "";
  {
    const ctrl = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try {
      await assert.rejects(
        () =>
          executeWeb2StatePreservingUpgrade({
            lease: ctrl.lease,
            trust: f.trust,
            chain: f.chain,
            now: Date.now,
            priorPolicy: f.priorPolicy,
            successorBootstrap: f.gen2Bootstrap,
            successorPolicy: f.successorPolicy,
            controllerApproval: f.gen2Approval,
            serviceConfigurationFile: serviceConfigPath,
            serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
            readback: {
              sessionCookieFile,
              expectedSessionAuthorId: f.gen1Session.authorId,
              expectedProfileDisplayName: f.gen1Profile.profile.displayName,
              timeoutMs: 25_000,
            },
            onPhasePersisted: async (phase, j) => {
              if (phase === "backing_up") {
                const dirName = `${f.installationId}-gen1-to-gen2-${j.upgradeDigest!.slice(0, 16)}`;
                staleForwardStagingDir = join(
                  backupsDir,
                  `.staging-${dirName}-crashed`,
                );
                await mkdir(staleForwardStagingDir, {
                  recursive: true,
                  mode: 0o700,
                });
                throw new Error("injected_crash_during_backing_up_forward");
              }
            },
            signRelease: async (body) => signRecord(body, f.trust, f.signingKey),
            signApplicationRelease: async (body) =>
              signRecord(body, f.trust, f.signingKey),
            signAdmission: async (body) => signRecord(body, f.trust, f.signingKey),
            signProfile: async (body) => signRecord(body, f.trust, f.signingKey),
          }),
        /injected_crash_during_backing_up_forward/,
      );
    } finally {
      await ctrl.closeControl();
    }
  }
  await lstat(staleForwardStagingDir);

  // --- Part A: Forward retry from backing_up cleans stale staging, reaches backed_up, and rolls back cleanly ---
  {
    const ctrl = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try {
      await assert.rejects(
        () =>
          executeWeb2StatePreservingUpgrade({
            lease: ctrl.lease,
            trust: f.trust,
            chain: f.chain,
            now: Date.now,
            priorPolicy: f.priorPolicy,
            successorBootstrap: f.gen2Bootstrap,
            successorPolicy: f.successorPolicy,
            controllerApproval: f.gen2Approval,
            serviceConfigurationFile: serviceConfigPath,
            serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
            readback: {
              sessionCookieFile,
              expectedSessionAuthorId: f.gen1Session.authorId,
              expectedProfileDisplayName: f.gen1Profile.profile.displayName,
              timeoutMs: 25_000,
            },
            onPhasePersisted: (phase) => {
              if (phase === "backed_up") {
                throw new Error("injected_pause_at_backed_up");
              }
            },
            signRelease: async (body) => signRecord(body, f.trust, f.signingKey),
            signApplicationRelease: async (body) =>
              signRecord(body, f.trust, f.signingKey),
            signAdmission: async (body) => signRecord(body, f.trust, f.signingKey),
            signProfile: async (body) => signRecord(body, f.trust, f.signingKey),
          }),
        /injected_pause_at_backed_up/,
      );
    } finally {
      await ctrl.closeControl();
    }
  }
  await assert.rejects(() => lstat(staleForwardStagingDir), /ENOENT/);
  const statusAtBackedUp = await inspectWeb2UpgradeStatus({
    trust: f.trust,
    priorPolicy: f.priorPolicy,
    successorPolicy: f.successorPolicy,
  });
  assert.equal(statusAtBackedUp.state, "in_progress");
  assert.equal(statusAtBackedUp.journalPhase, "backed_up");
  assert.equal(statusAtBackedUp.forwardOnlyBoundaryCrossed, false);
  assert(statusAtBackedUp.backupManifestPath);
  assert(statusAtBackedUp.backupManifestSha256);

  // Rollback from backed_up restores untouched gen-1 cleanly.
  const rbFromBackedUp = await runOperatorCli(appendCliPath, "rollback");
  assert.equal(rbFromBackedUp.exitCode, 0, rbFromBackedUp.stderr);
  assert.equal(JSON.parse(rbFromBackedUp.stdout.trim()).rolledBack, true);

  // --- Part B: Full append-only upgrade via installed operator CLI ---
  const upgRes = await runOperatorCli(appendCliPath, "upgrade");
  assert.equal(upgRes.exitCode, 0, upgRes.stderr);
  const upgOutcome = JSON.parse(
    upgRes.stdout.trim(),
  ) as Web2StatePreservingUpgradeOutcome;
  assert.equal(upgOutcome.generation, 2);
  assert.equal(upgOutcome.schemaMigrationMode, "append_only");
  assert.deepEqual(
    upgOutcome.appendedMigrations?.map((m) => m.name),
    [
      "0022_dance_private_practice.sql",
      "0023_dance_private_verdict_release.sql",
      "0024_reward_claim_expiry.sql",
    ],
  );
  assert(upgOutcome.backupManifestPath);
  assert.equal(
    await readFile(appendIngressConfigPath, "utf8"),
    expectedAppendSuccessorIngress,
    "append-only upgrade must promote ingress.Caddyfile for successor retainPublicIngress",
  );
  assert(upgOutcome.backupManifestSha256);

  // Completed receipt binds durable backup manifest digest; boot entry promoted to gen-2.
  const completedReceipt = await readPrivateJSON<CompletedWeb2UpgradeReceipt>(
    join(f.dirs.plan, "web2-upgrade-completed.json"),
  );
  assert.equal(
    completedReceipt.backupManifestSha256,
    upgOutcome.backupManifestSha256,
  );
  assert.equal(completedReceipt.schemaMigrationMode, "append_only");
  const bootGen2 = await resolveWeb2ServiceBootCommand(serviceConfigPath);
  assert.equal(bootGen2.releaseRoot, f.dirs.gen2Release);

  // Verify gen-2 serves preserved session, profile, post, 206 audio, and new mirrors.
  const g2Audio = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: `/api/public/posts/${f.postId}/audio`,
    headers: { range: "bytes=0-1023" },
  });
  assert.equal(g2Audio.status, 206);
  assert.equal(hash(g2Audio.body), preAudioRange0Sha);
  const g2Sess = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/session",
    headers: { cookie: f.sessionCookie },
  });
  assert.equal(g2Sess.status, 200);
  assert.equal(JSON.parse(g2Sess.body.toString("utf8")).authenticated, true);

  // --- Part C: Post-upgrade Dance submission writes (0022+0023 tables/triggers) + Dance R2 media ---
  {
    const ctrl = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try {
      const lc = await createLocalController(
        f.successorPolicy.body.target,
        ctrl.lease,
      );
      try {
        await lc.stop(AbortSignal.timeout(30_000), async () => {});
        const backupManifest = await readPrivateJSON<{
          applicationDatabaseRelPath: string;
        }>(completedReceipt.backupManifestPath!);
        const sql = new DatabaseSync(
          join(f.dirs.database, backupManifest.applicationDatabaseRelPath),
        );
        try {
          const acc = sql
            .prepare("SELECT account_id FROM community_accounts LIMIT 1")
            .get() as { account_id: string };
          sql
            .prepare(
              "INSERT INTO dance_host_context(community_id, revision, body_json) VALUES(?, 1, '{\"profile\":\"private-dance-v1\"}')",
            )
            .run(f.input.config.communityId);
          sql
            .prepare(
              "INSERT INTO dance_host_accounts(community_id, account_id, revision, body_json) VALUES(?, ?, 1, '{\"active\":true}')",
            )
            .run(f.input.config.communityId, acc.account_id);
          sql
            .prepare(
              "INSERT INTO dance_host_song_keys(community_id, song_key, post_id) VALUES(?, 'dance-song-key-1', ?)",
            )
            .run(f.input.config.communityId, f.postId);
          // 0022 trigger increments dance_host_context.revision automatically on account insert!
          const ctx = sql
            .prepare("SELECT revision FROM dance_host_context WHERE community_id=?")
            .get(f.input.config.communityId) as { revision: number };
          assert.equal(ctx.revision, 2);
        } finally {
          sql.close();
        }
        const mfDanceR2 = new Miniflare({
          modules: true,
          script: "export default { fetch() { return new Response('ok'); } }",
          compatibilityDate: "2026-08-06",
          r2Buckets: { MEDIA: `objects-${f.durableScope}` },
          r2Persist: f.dirs.objects,
        });
        const danceBucket = await mfDanceR2.getR2Bucket("MEDIA");
        await danceBucket.put(
          "dance/submissions/dance-sub-1/private-video.mp4",
          new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]),
        );
        await mfDanceR2.dispose();
        await rm(join(f.dirs.maintenance, "maintenance-guard.json"), {
          force: true,
        });
        await lc.start(AbortSignal.timeout(30_000), async () => {});
      } finally {
        await lc.dispose();
      }
    } finally {
      await ctrl.closeControl();
    }
  }

  // --- Part D: Pre-mutation restore refusals (ZERO effects on DB, control files, journal, containers!) ---
  const verifyGen2UntouchedAfterRefusedRestore = async () => {
    // No restore journal written!
    await assert.rejects(
      () => lstat(join(f.dirs.plan, "web2-restore-journal.json")),
      /ENOENT/,
    );
    // Boot entry still selects gen-2!
    const stillBootGen2 = await resolveWeb2ServiceBootCommand(serviceConfigPath);
    assert.equal(stillBootGen2.releaseRoot, f.dirs.gen2Release);
    // gen-2 container is STILL running!
    const dState = await f.docker.readState();
    const g2Container = Object.values(dState.containers).find(
      (c) => c.Name === "/" + f.successorPolicy.body.target.containers[0]!.name,
    );
    assert(g2Container?.State.Running === true, "gen-2 must remain running after refused restore");
    // Live DB STILL has 22 migrations and Dance revision 2!
    const backupManifest = await readPrivateJSON<{
      applicationDatabaseRelPath: string;
    }>(completedReceipt.backupManifestPath!);
    const checkSql = new DatabaseSync(
      join(f.dirs.database, backupManifest.applicationDatabaseRelPath),
      { readOnly: true },
    );
    try {
      const migCount = (
        checkSql
          .prepare("SELECT count(*) AS c FROM _pirate_linux_migrations")
          .get() as { c: number }
      ).c;
      assert.equal(migCount, 22);
      const rev = (
        checkSql
          .prepare("SELECT revision FROM dance_host_context WHERE community_id=?")
          .get(f.input.config.communityId) as { revision: number }
      ).revision;
      assert.equal(rev, 2);
    } finally {
      checkSql.close();
    }
  };

  // D1: Mismatched backup digest refused before any restore mutation.
  const badDigestRes = await runOperatorCli(appendCliPath, "restore-backup", [
    "--expected-manifest-sha256",
    "0".repeat(64),
  ]);
  assert.notEqual(badDigestRes.exitCode, 0);
  assert.match(badDigestRes.stderr, /web2_restore_backup_binding_mismatch/);
  await verifyGen2UntouchedAfterRefusedRestore();

  // D2 (A2 regression): Omitting successorPolicy while gen-2 is running MUST
  // refuse pre-mutation with ZERO effects on DB, control files, journal, or gen-2!
  const restoreWithoutSuccessorPath = join(f.root, "restore-no-successor-cli.json");
  {
    const baseCfg = JSON.parse(await readFile(appendCliPath, "utf8")) as Record<
      string,
      unknown
    >;
    delete baseCfg.successorPolicy;
    await writeFile(
      restoreWithoutSuccessorPath,
      JSON.stringify(baseCfg, null, 2) + "\n",
      { mode: 0o600 },
    );
  }
  const missingSuccRes = await runOperatorCli(
    restoreWithoutSuccessorPath,
    "restore-backup",
  );
  assert.notEqual(missingSuccRes.exitCode, 0);
  assert.match(missingSuccRes.stderr, /web2_restore_successor_policy_required/);
  await verifyGen2UntouchedAfterRefusedRestore();

  // D3: Wrong/mismatched successorPolicy refused with ZERO effects!
  const restoreWrongSuccessorPath = join(f.root, "restore-wrong-successor-cli.json");
  {
    const baseCfg = JSON.parse(await readFile(appendCliPath, "utf8")) as Record<
      string,
      unknown
    >;
    baseCfg.successorPolicy = f.priorPolicy;
    await writeFile(
      restoreWrongSuccessorPath,
      JSON.stringify(baseCfg, null, 2) + "\n",
      { mode: 0o600 },
    );
  }
  const wrongSuccRes = await runOperatorCli(
    restoreWrongSuccessorPath,
    "restore-backup",
  );
  assert.notEqual(wrongSuccRes.exitCode, 0);
  assert.match(wrongSuccRes.stderr, /web2_restore_successor_policy_mismatch/);
  await verifyGen2UntouchedAfterRefusedRestore();

  // D4: Unknown/unregistered container mounting stateRoots.database RW refused with ZERO effects!
  const rogueContainerId = "e".repeat(64);
  {
    const dState = await f.docker.readState();
    dState.containers.push({
      Id: rogueContainerId,
      Name: "/rogue-unknown-writer",
      Image: "sha256:" + "9".repeat(64),
      Config: {
        Image: "sha256:" + "9".repeat(64),
        Entrypoint: ["/bin/true"],
        Cmd: [],
        User: "1000:1000",
        Hostname: "rogue-unknown-writer",
        Labels: {},
      },
      HostConfig: {
        Privileged: false,
        ReadonlyRootfs: true,
        PidMode: "",
        RestartPolicy: { Name: "no" },
        CapDrop: ["ALL"],
        NetworkMode: "none",
      },
      Mounts: [
        {
          Source: f.dirs.database,
          Destination: "/var/lib/pirate/database",
          RW: true,
        },
      ],
      State: {
        Status: "running",
        Running: true,
        Pid: 0,
        ExitCode: 0,
        StartedAt: new Date().toISOString(),
        FinishedAt: "0001-01-01T00:00:00Z",
      },
    } as unknown as StubContainerRecord);
    await f.docker.writeState(dState);
  }
  try {
    const rogueRes = await runOperatorCli(appendCliPath, "restore-backup");
    assert.notEqual(rogueRes.exitCode, 0);
    assert.match(rogueRes.stderr, /unregistered_state_writer/);
    await verifyGen2UntouchedAfterRefusedRestore();
  } finally {
    const dState = await f.docker.readState();
    dState.containers = dState.containers.filter(
      (c) => c.Id !== rogueContainerId,
    );
    await f.docker.writeState(dState);
  }

  // D5: Non-empty cross-generation stateRoots.jobs refuses with ZERO effects
  //     and --action status reports pending/dead counts without contents;
  //     inert dead letters (`d:*`) are preserved and allowed!
  const jobsNsDir = join(f.dirs.jobs, `queue-v1-${f.durableScope}`);
  await mkdir(jobsNsDir, { recursive: true, mode: 0o700 });
  const jobsQueueSqlite = join(jobsNsDir, `${"b".repeat(64)}.sqlite`);
  const jobsMetaSqlite = join(jobsNsDir, "metadata.sqlite");
  const v8Blob = (tag: string) =>
    Buffer.concat([Buffer.from([0xff, 0x0f]), Buffer.from(tag, "utf8")]);
  const pendingSecretSentinel = "PENDING_DANCE_JOB_SECRET_9912";
  const deadSecretSentinel = "INERT_DEAD_LETTER_SECRET_8821";
  {
    const qSql = new DatabaseSync(jobsQueueSqlite);
    try {
      qSql.exec(
        "CREATE TABLE _cf_KV(key TEXT PRIMARY KEY, value BLOB); CREATE TABLE _cf_METADATA(key TEXT PRIMARY KEY, value BLOB);",
      );
      qSql
        .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
        .run("identity", v8Blob("identity-v1"));
      qSql
        .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
        .run("stats", v8Blob("stats-pending"));
      qSql
        .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
        .run("t:0000001796600000:dance-job-1", v8Blob("dance-job-1"));
      qSql
        .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
        .run("m:dance-job-1", v8Blob(pendingSecretSentinel));
      qSql
        .prepare("INSERT INTO _cf_METADATA VALUES(?, ?)")
        .run("version", v8Blob("1"));
    } finally {
      qSql.close();
    }
    const mSql = new DatabaseSync(jobsMetaSqlite);
    try {
      mSql.exec("CREATE TABLE _cf_ALARM(id INTEGER PRIMARY KEY, time INTEGER);");
      mSql.prepare("INSERT INTO _cf_ALARM VALUES(1, 1796600000000)").run();
    } finally {
      mSql.close();
    }
  }
  const statusPendingRes = await runOperatorCli(appendCliPath, "status");
  assert.equal(statusPendingRes.exitCode, 0, statusPendingRes.stderr);
  assert.ok(
    !statusPendingRes.stdout.includes(pendingSecretSentinel),
    "status output must never leak queue contents",
  );
  const statusPending = JSON.parse(statusPendingRes.stdout.trim()) as {
    queueState: {
      compatible: boolean;
      pendingMessages: number;
      deadMessages: number;
      pendingAlarms: number;
    };
  };
  assert.equal(statusPending.queueState.compatible, false);
  assert.equal(statusPending.queueState.pendingMessages, 1);
  assert.equal(statusPending.queueState.deadMessages, 0);
  assert.equal(statusPending.queueState.pendingAlarms, 1);

  const dirtyQueueRes = await runOperatorCli(appendCliPath, "restore-backup");
  assert.notEqual(dirtyQueueRes.exitCode, 0);
  assert.match(dirtyQueueRes.stderr, /web2_restore_queue_state_incompatible/);
  await verifyGen2UntouchedAfterRefusedRestore();

  // Move pending entry to an inert dead letter (`d:dead-job-1`) with empty _cf_ALARM:
  // --action status must report compatible: true, pendingMessages: 0, deadMessages: 1,
  // and restore must preserve the inert dead letter without blocking!
  {
    const qSql = new DatabaseSync(jobsQueueSqlite);
    try {
      qSql.exec("DELETE FROM _cf_KV WHERE key LIKE 't:%' OR key LIKE 'm:%'");
      qSql
        .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
        .run("d:dead-job-1", v8Blob(deadSecretSentinel));
    } finally {
      qSql.close();
    }
    const mSql = new DatabaseSync(jobsMetaSqlite);
    try {
      mSql.exec("DELETE FROM _cf_ALARM");
    } finally {
      mSql.close();
    }
  }
  const statusDeadRes = await runOperatorCli(appendCliPath, "status");
  assert.equal(statusDeadRes.exitCode, 0, statusDeadRes.stderr);
  assert.ok(
    !statusDeadRes.stdout.includes(deadSecretSentinel),
    "status output must never leak dead-letter contents",
  );
  const statusDead = JSON.parse(statusDeadRes.stdout.trim()) as {
    queueState: {
      compatible: boolean;
      pendingMessages: number;
      deadMessages: number;
      pendingAlarms: number;
    };
  };
  assert.equal(statusDead.queueState.compatible, true);
  assert.equal(statusDead.queueState.pendingMessages, 0);
  assert.equal(statusDead.queueState.deadMessages, 1);
  assert.equal(statusDead.queueState.pendingAlarms, 0);

  // Post-stop pending queue dead-end regression (REVIEW-9b862910 part 3 finding 1):
  // seed a pending queue entry + alarm BETWEEN initial preflight and the post-stop
  // queue check (via onRestorePhasePersisted("stopping_successor")), confirm restore
  // refuses after persisting web2-restore-journal.json and stopping gen-2, confirm
  // upgrade/rollback/boot guard refuse web2_restore_in_progress, then run the
  // supported --action abort-restore-pre-swap recovery and prove the pending payload
  // is preserved untouched, gen-1 never starts, gen-2 restarts cleanly, and the
  // restore journal is cleared!
  const postStopSecretSentinel = "POST_STOP_RACE_QUEUE_PAYLOAD_DO_NOT_LEAK_4419";
  {
    const ctrl = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try {
      await assert.rejects(
        () =>
          restoreWeb2PreMigrationBackup({
            lease: ctrl.lease,
            trust: f.trust,
            priorPolicy: f.priorPolicy,
            successorPolicy: f.successorPolicy,
            readback: {
              sessionCookieFile,
              expectedSessionAuthorId: f.gen1Session.authorId,
              expectedProfileDisplayName: f.gen1Profile.profile.displayName,
              timeoutMs: 25_000,
            },
            now: Date.now,
            onRestorePhasePersisted: (phase) => {
              if (phase === "stopping_successor") {
                const qSql = new DatabaseSync(jobsQueueSqlite);
                try {
                  qSql
                    .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
                    .run(
                      "t:0000001796600999:post-stop-race-1",
                      v8Blob("post-stop-race-1"),
                    );
                  qSql
                    .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
                    .run("m:post-stop-race-1", v8Blob(postStopSecretSentinel));
                } finally {
                  qSql.close();
                }
                const mSql = new DatabaseSync(jobsMetaSqlite);
                try {
                  mSql
                    .prepare("INSERT INTO _cf_ALARM VALUES(9, 1796600999000)")
                    .run();
                } finally {
                  mSql.close();
                }
              }
            },
          }),
        /web2_restore_queue_state_incompatible/,
      );
    } finally {
      await ctrl.closeControl();
    }
    const strandedJournal = await readPrivateJSON<{ phase: string }>(
      join(f.dirs.plan, "web2-restore-journal.json"),
    );
    assert.equal(strandedJournal.phase, "stopping_successor");
    await assert.rejects(
      () => assertNoInProgressWeb2Upgrade(f.dirs.plan),
      /web2_restore_in_progress_control_service_refused/,
    );
    const retryBlocked = await runOperatorCli(appendCliPath, "restore-backup");
    assert.notEqual(retryBlocked.exitCode, 0);
    assert.match(retryBlocked.stderr, /web2_restore_queue_state_incompatible/);
    const abortRes = await runOperatorCli(
      appendCliPath,
      "abort-restore-pre-swap",
    );
    assert.equal(abortRes.exitCode, 0, abortRes.stderr);
    assert.ok(
      !abortRes.stdout.includes(postStopSecretSentinel),
      "abort-restore-pre-swap must never leak pending queue payload",
    );
    const abortOutcome = JSON.parse(abortRes.stdout.trim()) as {
      aborted: boolean;
      fromPhase: string;
      restartedGeneration: number;
      queueState: {
        pendingMessages: number;
        deadMessages: number;
        pendingAlarms: number;
      };
    };
    assert.equal(abortOutcome.aborted, true);
    assert.equal(abortOutcome.fromPhase, "stopping_successor");
    assert.equal(abortOutcome.restartedGeneration, 2);
    assert.equal(abortOutcome.queueState.pendingMessages, 1);
    assert.equal(abortOutcome.queueState.deadMessages, 1);
    assert.equal(abortOutcome.queueState.pendingAlarms, 1);
    await assert.rejects(
      () => lstat(join(f.dirs.plan, "web2-restore-journal.json")),
      /ENOENT/,
    );
    // Gen-2 is running again, gen-1 was never started, and the pending payload is intact!
    const dAfterAbort = await f.docker.readState();
    assert.equal(
      dAfterAbort.containers.some(
        (c) =>
          c.Name === "/" + f.successorPolicy.body.target.containers[0]!.name &&
          c.State.Running,
      ),
      true,
    );
    assert.equal(
      dAfterAbort.containers.some(
        (c) =>
          c.Name === "/" + f.priorPolicy.body.target.containers[0]!.name &&
          c.State.Running,
      ),
      false,
    );
    {
      const qCheck = new DatabaseSync(jobsQueueSqlite);
      try {
        const preservedRow = qCheck
          .prepare("SELECT value FROM _cf_KV WHERE key = 'm:post-stop-race-1'")
          .get() as { value: Uint8Array } | undefined;
        assert.ok(preservedRow, "pending queue payload must be preserved intact");
        assert.deepEqual(
          Buffer.from(preservedRow.value),
          v8Blob(postStopSecretSentinel),
        );
        // Simulate gen-2 draining the pending message before continuing restore test.
        qCheck.exec("DELETE FROM _cf_KV WHERE key LIKE 't:%' OR key LIKE 'm:%'");
      } finally {
        qCheck.close();
      }
      const mClean = new DatabaseSync(jobsMetaSqlite);
      try {
        mClean.exec("DELETE FROM _cf_ALARM");
      } finally {
        mClean.close();
      }
    }
  }

  // R3 regression: simulate a non-zero / OOM-killed gen-2 successor container
  // (ExitCode 137, OOMKilled: true, Pid: 0, Status: "exited") BEFORE restore!
  const gen1ContainerName = f.priorPolicy.body.target.containers[0]!.name;
  const gen2ContainerName = f.successorPolicy.body.target.containers[0]!.name;
  {
    const dState = await f.docker.readState();
    const gen2Row = dState.containers.find(
      (c) => c.Name === "/" + gen2ContainerName,
    )!;
    assert(gen2Row, "expected gen-2 container before R3 crash simulation");
    if (gen2Row.State.Pid > 0) {
      // Kill the entire detached process group so stub launcher + workerd child exit cleanly with zero leaks.
      try {
        process.kill(-gen2Row.State.Pid, "SIGKILL");
      } catch {
        try {
          process.kill(gen2Row.State.Pid, "SIGKILL");
        } catch {
          // already exited
        }
      }
      const killDeadline = Date.now() + 5_000;
      while (Date.now() < killDeadline) {
        try {
          process.kill(gen2Row.State.Pid, 0);
          await new Promise((r) => setTimeout(r, 50));
        } catch {
          break;
        }
      }
    }
    gen2Row.State = {
      ...gen2Row.State,
      Status: "exited",
      Running: false,
      Paused: false,
      Restarting: false,
      Dead: false,
      Pid: 0,
      ExitCode: 137,
      OOMKilled: true,
      FinishedAt: new Date().toISOString(),
    } as StubContainerRecord["State"];
    await f.docker.writeState(dState);
  }

  // --- Part E: Interrupted restore across EVERY critical restore journal boundary ---
  const runInterruptedRestore = async (opts: {
    failAtPhase?: Web2RestorePhase;
    crashDuringDatabaseSwap?: boolean;
    allowAbsentPreSwapSuccessor?: boolean;
  }) => {
    const ctrl = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try {
      await restoreWeb2PreMigrationBackup({
        lease: ctrl.lease,
        trust: f.trust,
        priorPolicy: f.priorPolicy,
        successorPolicy: f.successorPolicy,
        readback: {
          sessionCookieFile,
          expectedSessionAuthorId: f.gen1Session.authorId,
          expectedProfileDisplayName: f.gen1Profile.profile.displayName,
          timeoutMs: 25_000,
        },
        now: Date.now,
        allowAbsentPreSwapSuccessor: opts.allowAbsentPreSwapSuccessor,
        injectCrashDuringDatabaseSwap: opts.crashDuringDatabaseSwap,
        onRestorePhasePersisted: (phase) => {
          if (opts.failAtPhase && phase === opts.failAtPhase) {
            throw new Error(`injected_restore_crash_${phase}`);
          }
        },
      });
    } finally {
      await ctrl.closeControl();
    }
  };

  // Crash 1: after preserving_successor (before DB swap) on the OOM-crashed gen-2!
  await assert.rejects(
    () => runInterruptedRestore({ failAtPhase: "swapping_database" }),
    /injected_restore_crash_swapping_database/,
  );
  // While web2-restore-journal.json exists, control-service startup & upgrade MUST refuse!
  await assert.rejects(
    () => assertNoInProgressWeb2Upgrade(f.dirs.plan),
    /web2_restore_in_progress_control_service_refused/,
  );
  const upgDuringRestore = await runOperatorCli(appendCliPath, "upgrade");
  assert.notEqual(upgDuringRestore.exitCode, 0);
  assert.match(upgDuringRestore.stderr, /web2_restore_in_progress/);

  // W1 & Custody Regressions at swapping_database:
  const bManifestForSwap = await readPrivateJSON<{
    applicationDatabaseRelPath: string;
  }>(completedReceipt.backupManifestPath!);
  const liveAppDbPath = join(
    f.dirs.database,
    bManifestForSwap.applicationDatabaseRelPath,
  );
  const restoreJournalBeforeW1 = await readPrivateJSON<{
    restoreId: string;
    phase: string;
    preservedSuccessorDir?: string;
  }>(join(f.dirs.plan, "web2-restore-journal.json"));

  // W1-Neg1: Foreign / replaced container ID before swap MUST keep refusing!
  {
    const dState = await f.docker.readState();
    const gen2Row = dState.containers.find(
      (c) => c.Name === "/" + gen2ContainerName,
    )!;
    const origId = gen2Row.Id;
    gen2Row.Id = "f".repeat(64);
    await f.docker.writeState(dState);
    try {
      await assert.rejects(
        () => runInterruptedRestore({}),
        /web2_restore_successor_custody_changed/,
      );
      const liveCheck = new DatabaseSync(liveAppDbPath, { readOnly: true });
      try {
        assert.equal(
          (
            liveCheck
              .prepare("SELECT COUNT(*) AS c FROM _pirate_linux_migrations")
              .get() as { c: number }
          ).c,
          22,
        );
      } finally {
        liveCheck.close();
      }
    } finally {
      const restoreState = await f.docker.readState();
      const row = restoreState.containers.find(
        (c) => c.Name === "/" + gen2ContainerName,
      )!;
      row.Id = origId;
      await f.docker.writeState(restoreState);
    }
  }

  // W1-Neg2: Mid-swap durable evidence (.restore-db-old-<restoreId> present) +
  // custody change MUST refuse with web2_restore_swap_state_ambiguous!
  const syntheticOldDir = join(
    dirname(f.dirs.database),
    `.restore-db-old-${restoreJournalBeforeW1.restoreId}`,
  );
  {
    const dState = await f.docker.readState();
    const gen2Row = dState.containers.find(
      (c) => c.Name === "/" + gen2ContainerName,
    )!;
    gen2Row.State.StartedAt = new Date(Date.now() + 1000).toISOString();
    (gen2Row.State as { FinishedAt?: string }).FinishedAt = new Date(
      Date.now() + 2000,
    ).toISOString();
    await f.docker.writeState(dState);
    await mkdir(syntheticOldDir, { recursive: true, mode: 0o700 });
    try {
      await assert.rejects(
        () => runInterruptedRestore({}),
        /web2_restore_swap_state_ambiguous/,
      );
    } finally {
      await rm(syntheticOldDir, { recursive: true, force: true });
    }
  }

  // W1 SAFE PRE-SWAP RECOVERY (WITHOUT resetting stub timestamps!):
  // Keep the advanced StartedAt/FinishedAt from the restarted SAME gen-2 container,
  // apply an intervening Dance DB write (revision 2 -> 3), and FIRST interrupt
  // right after persisting the rewind to `stopping_successor` so we verify
  // boundSuccessorIds survives the persisted rewind!
  {
    const w1Db = new DatabaseSync(liveAppDbPath);
    try {
      w1Db
        .prepare(
          "UPDATE dance_host_context SET revision = 3 WHERE community_id = ?",
        )
        .run(f.input.config.communityId);
    } finally {
      w1Db.close();
    }
  }
  await assert.rejects(
    () => runInterruptedRestore({ failAtPhase: "stopping_successor" }),
    /injected_restore_crash_stopping_successor/,
  );
  const restoreJournalAtRewind = await readPrivateJSON<{
    restoreId: string;
    phase: string;
    reobserveCount?: number;
    boundSuccessorIds?: Record<string, string | null>;
  }>(join(f.dirs.plan, "web2-restore-journal.json"));
  assert.equal(restoreJournalAtRewind.phase, "stopping_successor");
  assert.equal(restoreJournalAtRewind.reobserveCount, 1);
  assert.ok(
    restoreJournalAtRewind.boundSuccessorIds &&
      typeof restoreJournalAtRewind.boundSuccessorIds.application === "string" &&
      restoreJournalAtRewind.boundSuccessorIds.application.length > 0,
    `expected immutable boundSuccessorIds persisted across rewind, got: ${JSON.stringify(restoreJournalAtRewind.boundSuccessorIds)}`,
  );

  // W1-Neg3 (REVIEW-6174d192 finding 1): while paused at the persisted rewind
  // `stopping_successor`, a vanished/missing successor container MUST refuse
  // with web2_restore_successor_custody_changed rather than replacing the bound
  // ID with null and proceeding to database swap!
  {
    const dState = await f.docker.readState();
    const savedRow = structuredClone(
      dState.containers.find((c) => c.Name === "/" + gen2ContainerName)!,
    );
    dState.containers = dState.containers.filter(
      (c) => c.Name !== "/" + gen2ContainerName,
    );
    await f.docker.writeState(dState);
    try {
      await assert.rejects(
        () => runInterruptedRestore({}),
        /web2_restore_successor_custody_changed/,
      );
      const journalAfterMissing = await readPrivateJSON<{ phase: string }>(
        join(f.dirs.plan, "web2-restore-journal.json"),
      );
      assert.equal(journalAfterMissing.phase, "stopping_successor");
      const liveCheck = new DatabaseSync(liveAppDbPath, { readOnly: true });
      try {
        assert.equal(
          (
            liveCheck
              .prepare("SELECT COUNT(*) AS c FROM _pirate_linux_migrations")
              .get() as { c: number }
          ).c,
          22,
        );
      } finally {
        liveCheck.close();
      }
      // Evidence-bound opt-in exit for an absent/pruned pre-swap successor
      // container (REVIEW-9b862910 part 1 finding 4): when swapEvidence is
      // not_started and every successor container is absent, passing
      // allowAbsentPreSwapSuccessor acknowledges the missing container, updates
      // boundSuccessorIds to null, and advances cleanly past stopping_successor!
      const savedJournalBytes = await readFile(
        join(f.dirs.plan, "web2-restore-journal.json"),
      );
      try {
        await assert.rejects(
          () =>
            runInterruptedRestore({
              allowAbsentPreSwapSuccessor: true,
              failAtPhase: "preserving_successor",
            }),
          /injected_restore_crash_preserving_successor/,
        );
        const journalAfterAbsentExit = await readPrivateJSON<{
          phase: string;
          boundSuccessorIds?: Record<string, string | null>;
        }>(join(f.dirs.plan, "web2-restore-journal.json"));
        assert.equal(journalAfterAbsentExit.phase, "preserving_successor");
        assert.equal(journalAfterAbsentExit.boundSuccessorIds?.application, null);
      } finally {
        await writeFile(
          join(f.dirs.plan, "web2-restore-journal.json"),
          savedJournalBytes,
          { mode: 0o600 },
        );
      }
    } finally {
      const restoreState = await f.docker.readState();
      restoreState.containers.push(savedRow);
      await f.docker.writeState(restoreState);
    }
  }

  // W1-Neg4: while paused at the persisted rewind `stopping_successor`, a
  // foreign container ID MUST also refuse with web2_restore_successor_custody_changed,
  // even if allowAbsentPreSwapSuccessor is explicitly enabled!
  {
    const dState = await f.docker.readState();
    const gen2Row = dState.containers.find(
      (c) => c.Name === "/" + gen2ContainerName,
    )!;
    const origId = gen2Row.Id;
    gen2Row.Id = "e".repeat(64);
    await f.docker.writeState(dState);
    try {
      await assert.rejects(
        () => runInterruptedRestore({}),
        /web2_restore_successor_custody_changed/,
      );
      await assert.rejects(
        () => runInterruptedRestore({ allowAbsentPreSwapSuccessor: true }),
        /web2_restore_successor_custody_changed/,
      );
    } finally {
      const restoreState = await f.docker.readState();
      const row = restoreState.containers.find(
        (c) => c.Name === "/" + gen2ContainerName,
      )!;
      row.Id = origId;
      await f.docker.writeState(restoreState);
    }
  }

  // Now resume from the persisted `stopping_successor` rewind with the SAME
  // authenticated container (still carrying its advanced StartedAt/FinishedAt):
  // restore must validate boundSuccessorIds, stop/re-observe, preserve the
  // intervening revision=3 write afresh into <restoreId>-reobserve-1, and reach
  // swapping_database cleanly!
  await assert.rejects(
    () => runInterruptedRestore({ failAtPhase: "swapping_database" }),
    /injected_restore_crash_swapping_database/,
  );
  const restoreJournalAfterW1 = await readPrivateJSON<{
    restoreId: string;
    phase: string;
    reobserveCount?: number;
    boundSuccessorIds?: Record<string, string | null>;
    preservedSuccessorDir?: string;
  }>(join(f.dirs.plan, "web2-restore-journal.json"));
  assert.equal(restoreJournalAfterW1.reobserveCount, 1);
  assert.deepEqual(
    restoreJournalAfterW1.boundSuccessorIds,
    restoreJournalAtRewind.boundSuccessorIds,
  );
  assert.ok(
    restoreJournalAfterW1.preservedSuccessorDir?.endsWith("-reobserve-1"),
    `expected fresh reobserve snapshot dir, got: ${restoreJournalAfterW1.preservedSuccessorDir}`,
  );
  assert.notEqual(
    restoreJournalAfterW1.preservedSuccessorDir,
    restoreJournalBeforeW1.preservedSuccessorDir,
  );

  // Crash 2: mid-database swap (right after moving live DB aside!)
  await assert.rejects(
    () => runInterruptedRestore({ crashDuringDatabaseSwap: true }),
    /injected_restore_crash_during_database_swap/,
  );

  // Crash 2b (failed removal acknowledgement): crash at removing_successor,
  // verify post-swap custody change STILL REFUSES, then remove the Docker
  // container while leaving its stale resources/<id>.json on disk -> resume MUST
  // idempotently unlink the stale resource record with zero EEXIST!
  await assert.rejects(
    () => runInterruptedRestore({ failAtPhase: "removing_successor" }),
    /injected_restore_crash_removing_successor/,
  );
  // Post-swap --action abort-restore-pre-swap MUST refuse unconditionally!
  const postSwapAbortRes = await runOperatorCli(
    appendCliPath,
    "abort-restore-pre-swap",
  );
  assert.notEqual(postSwapAbortRes.exitCode, 0);
  assert.match(postSwapAbortRes.stderr, /web2_restore_abort_past_swap_boundary/);
  {
    const dState = await f.docker.readState();
    const gen2Row = dState.containers.find(
      (c) => c.Name === "/" + gen2ContainerName,
    )!;
    const postSwapStartedAt = gen2Row.State.StartedAt;
    gen2Row.State.StartedAt = new Date(Date.now() + 9000).toISOString();
    await f.docker.writeState(dState);
    try {
      await assert.rejects(
        () => runInterruptedRestore({}),
        /web2_restore_successor_custody_changed/,
      );
    } finally {
      const cleanAfterPostSwap = await f.docker.readState();
      const row = cleanAfterPostSwap.containers.find(
        (c) => c.Name === "/" + gen2ContainerName,
      )!;
      row.State.StartedAt = postSwapStartedAt;
      await f.docker.writeState(cleanAfterPostSwap);
    }
  }
  {
    const dState = await f.docker.readState();
    dState.containers = dState.containers.filter(
      (c) => c.Name !== "/" + gen2ContainerName,
    );
    await f.docker.writeState(dState);
  }

  // Crash 3: after restoring_control_files -> recovery records MUST STILL EXIST before readback!
  await assert.rejects(
    () => runInterruptedRestore({ failAtPhase: "starting_predecessor" }),
    /injected_restore_crash_starting_predecessor/,
  );
  await lstat(join(f.dirs.plan, "web2-upgrade-completed.json"));
  await lstat(join(f.dirs.plan, "web2-upgrade.json"));
  await lstat(join(f.dirs.plan, "web2-restore-journal.json"));

  // R2B(d) Phase 6 queue recheck regression: a pending queue entry injected while at
  // starting_predecessor MUST refuse BEFORE starting gen-1!
  {
    const qSql = new DatabaseSync(jobsQueueSqlite);
    try {
      qSql
        .prepare("INSERT INTO _cf_KV VALUES(?, ?)")
        .run("m:late-pending-1", v8Blob("late-pending-payload"));
    } finally {
      qSql.close();
    }
    try {
      const lateQueueRes = await runOperatorCli(
        appendCliPath,
        "restore-backup",
      );
      assert.notEqual(lateQueueRes.exitCode, 0);
      assert.match(
        lateQueueRes.stderr,
        /web2_restore_queue_state_incompatible/,
      );
      // Verify gen-1 was NOT started!
      const dAfter = await f.docker.readState();
      assert.equal(
        dAfter.containers.some(
          (c) => c.Name === "/" + gen1ContainerName && c.State.Running,
        ),
        false,
      );
    } finally {
      const qSqlClean = new DatabaseSync(jobsQueueSqlite);
      try {
        qSqlClean.exec("DELETE FROM _cf_KV WHERE key = 'm:late-pending-1'");
      } finally {
        qSqlClean.close();
      }
    }
  }

  // Crash 4: after starting_predecessor -> recovery records STILL EXIST until verifying_predecessor!
  await assert.rejects(
    () => runInterruptedRestore({ failAtPhase: "verifying_predecessor" }),
    /injected_restore_crash_verifying_predecessor/,
  );
  await lstat(join(f.dirs.plan, "web2-upgrade-completed.json"));
  await lstat(join(f.dirs.plan, "web2-restore-journal.json"));

  // Dead-CLI control-lock reclamation regression:
  // (a) an ordinary web2-service.ts lock (no ownerKind: "web2-upgrade-cli") MUST NOT be reclaimed!
  const controlLockPath = join(f.dirs.control, "active-web2-service.json");
  const myProc = await processIdentity(process.pid);
  assert(myProc);
  await writeFile(
    controlLockPath,
    JSON.stringify({
      schema: "pirate.web2-service-control/1",
      installationId: f.installationId,
      operationId: "web2-service-ordinary-dead",
      holder: { ...myProc, hostPid: 99999999, startTicks: "1" },
    }) + "\n",
    { mode: 0o600 },
  );
  const serviceLockBlocked = await runOperatorCli(
    appendCliPath,
    "restore-backup",
  );
  assert.notEqual(serviceLockBlocked.exitCode, 0);
  assert.match(
    serviceLockBlocked.stderr,
    /web2_service_control_lock_not_reclaimable/,
  );
  // (b) a live web2-upgrade-cli lock MUST NOT be reclaimed!
  await writeFile(
    controlLockPath,
    JSON.stringify({
      schema: "pirate.web2-service-control/1",
      installationId: f.installationId,
      operationId: "web2-service-cli-live",
      ownerKind: "web2-upgrade-cli",
      holder: myProc,
    }) + "\n",
    { mode: 0o600 },
  );
  const liveCliLockBlocked = await runOperatorCli(
    appendCliPath,
    "restore-backup",
  );
  assert.notEqual(liveCliLockBlocked.exitCode, 0);
  assert.match(
    liveCliLockBlocked.stderr,
    /web2_service_control_owner_still_active/,
  );
  // (c) Concurrent dead-CLI lock reclaim serialization across two real competing
  // OS processes via acquireWeb2ServiceControl: EXACTLY ONE wins and holds
  // assertHeld(), the second fails with web2_service_control_owner_still_active!
  await writeFile(
    controlLockPath,
    JSON.stringify({
      schema: "pirate.web2-service-control/1",
      installationId: f.installationId,
      operationId: "web2-service-cli-concurrent-dead",
      ownerKind: "web2-upgrade-cli",
      holder: { ...myProc, hostPid: 99999999, startTicks: "1" },
    }) + "\n",
    { mode: 0o600 },
  );
  {
    const leaseModUrl = pathToFileURL(
      join(process.cwd(), "deploy/linux/web2-service-lease.ts"),
    ).href;
    const entrantCode = `
      import { acquireWeb2ServiceControl } from ${JSON.stringify(leaseModUrl)};
      const [dir, inst] = process.argv.slice(1);
      try {
        const ctrl = await acquireWeb2ServiceControl(dir, inst, {
          ownerKind: "web2-upgrade-cli",
          reclaimDeadOwnerKind: "web2-upgrade-cli",
        });
        await new Promise((r) => setTimeout(r, 400));
        await ctrl.lease.assertHeld();
        await ctrl.closeControl();
        process.stdout.write("WON\\n");
      } catch (err) {
        process.stderr.write(String(err instanceof Error ? err.message : err) + "\\n");
        process.exit(1);
      }
    `;
    const runEntrant = () =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve) => {
          const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", entrantCode, f.dirs.control, f.installationId],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let out = "";
          let err = "";
          child.stdout?.on("data", (d: Buffer | string) => { out += String(d); });
          child.stderr?.on("data", (d: Buffer | string) => { err += String(d); });
          child.once("exit", (code: number | null) => resolve({ code, stdout: out, stderr: err }));
        },
      );
    const [r1, r2] = await Promise.all([runEntrant(), runEntrant()]);
    const winners = [r1, r2].filter((r) => r.code === 0 && r.stdout.trim() === "WON");
    const losers = [r1, r2].filter((r) => r.code !== 0);
    assert.equal(
      winners.length,
      1,
      `expected exactly 1 concurrent dead-CLI reclaim winner; r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`,
    );
    assert.equal(losers.length, 1);
    assert.match(
      losers[0]!.stderr,
      /web2_service_control_owner_still_active|EEXIST/,
    );
  }
  // (d) Atomic owner-record publication + crash-between-link-and-unlink recovery:
  // simulate a dead CLI publisher SIGKILLed after link(tmp, lockPath) before
  // unlink(tmp) (nlink === 2). The next CLI entrant must unlink only the orphaned
  // same-inode sibling, reclaim the dead lock, and publish complete JSON with nlink === 1.
  {
    const orphanTmp = join(
      f.dirs.control,
      ".active-web2-service.99999999.orphan.tmp",
    );
    await writeFile(
      orphanTmp,
      JSON.stringify({
        schema: "pirate.web2-service-control/1",
        installationId: f.installationId,
        operationId: "web2-service-cli-dead-orphan-link",
        ownerKind: "web2-upgrade-cli",
        holder: { ...myProc, hostPid: 99999999, startTicks: "1" },
      }) + "\n",
      { mode: 0o600 },
    );
    const { link: fsLink } = await import("node:fs/promises");
    await fsLink(orphanTmp, controlLockPath);
    assert.equal((await lstat(controlLockPath)).nlink, 2);
    const { acquireWeb2ServiceControl } = await import(
      "../deploy/linux/web2-service-lease.ts"
    );
    const ctrl = await acquireWeb2ServiceControl(
      f.dirs.control,
      f.installationId,
      {
        ownerKind: "web2-upgrade-cli",
        reclaimDeadOwnerKind: "web2-upgrade-cli",
      },
    );
    try {
      const liveStat = await lstat(controlLockPath);
      assert.equal(liveStat.nlink, 1);
      await assert.rejects(() => lstat(orphanTmp), /ENOENT/);
      const liveLock = JSON.parse(await readFile(controlLockPath, "utf8")) as {
        ownerKind?: string;
        holder?: { hostPid?: number };
      };
      assert.equal(liveLock.ownerKind, "web2-upgrade-cli");
      assert.equal(liveLock.holder?.hostPid, process.pid);
      await ctrl.lease.assertHeld();
    } finally {
      await ctrl.closeControl();
    }
  }
  // (e) PID-reuse check (REVIEW-9b862910 part 2 finding 5): a dead CLI lock
  // carrying our own current PID but different hostStartTicks MUST be reclaimed!
  {
    await writeFile(
      controlLockPath,
      JSON.stringify({
        schema: "pirate.web2-service-control/1",
        installationId: f.installationId,
        operationId: "web2-service-cli-reused-pid-dead",
        ownerKind: "web2-upgrade-cli",
        holder: {
          ...myProc,
          hostPid: process.pid,
          hostStartTicks: myProc.hostStartTicks === "1" ? "2" : "1",
        },
      }) + "\n",
      { mode: 0o600 },
    );
    const { acquireWeb2ServiceControl } = await import(
      "../deploy/linux/web2-service-lease.ts"
    );
    const ctrl = await acquireWeb2ServiceControl(
      f.dirs.control,
      f.installationId,
      {
        ownerKind: "web2-upgrade-cli",
        reclaimDeadOwnerKind: "web2-upgrade-cli",
      },
    );
    try {
      await ctrl.lease.assertHeld();
    } finally {
      await ctrl.closeControl();
    }
  }
  // (f) a proven-dead web2-upgrade-cli lock (e.g. after SIGKILL) IS reclaimed cleanly on CLI resume!
  await writeFile(
    controlLockPath,
    JSON.stringify({
      schema: "pirate.web2-service-control/1",
      installationId: f.installationId,
      operationId: "web2-service-cli-sigkilled",
      ownerKind: "web2-upgrade-cli",
      holder: { ...myProc, hostPid: 99999999, startTicks: "1" },
    }) + "\n",
    { mode: 0o600 },
  );

  // Final resume via installed operator CLI --action restore-backup completes cleanly!
  const restoreRes = await runOperatorCli(appendCliPath, "restore-backup");
  assert.equal(restoreRes.exitCode, 0, restoreRes.stderr);
  const restoreOutcome = JSON.parse(
    restoreRes.stdout.trim(),
  ) as Web2RestoreOutcome;
  assert.equal(restoreOutcome.restored, true);
  assert.equal(restoreOutcome.idempotentReplay, false);
  assert.equal(restoreOutcome.restoredGeneration, 1);
  assert(restoreOutcome.preUpgradeObjectsVerified >= 1);
  assert(restoreOutcome.postUpgradeAddedObjectsCount >= 1);
  assert.equal(restoreOutcome.queueState.pendingMessages, 0);
  assert.equal(restoreOutcome.queueState.deadMessages, 1);
  assert.equal(restoreOutcome.queueState.pendingAlarms, 0);
  assert.ok(
    !restoreRes.stdout.includes(deadSecretSentinel),
    "restore outcome must never expose dead-letter contents",
  );

  // Recovery records deleted ONLY AFTER verified predecessor readback!
  await assert.rejects(
    () => lstat(join(f.dirs.plan, "web2-upgrade-completed.json")),
    /ENOENT/,
  );
  await assert.rejects(
    () => lstat(join(f.dirs.plan, "web2-upgrade.json")),
    /ENOENT/,
  );
  await assert.rejects(
    () => lstat(join(f.dirs.plan, "web2-restore-journal.json")),
    /ENOENT/,
  );

  // Durable restore receipt accounts for post-upgrade Dance R2 video object
  // and inert dead-letter count (without exposing dead-letter contents)!
  const restoreReceipt = await readPrivateJSON<Web2RestoreCompletedReceipt>(
    join(f.dirs.plan, "web2-restore-completed.json"),
  );
  assert.equal(restoreReceipt.queueState.pendingMessages, 0);
  assert.equal(restoreReceipt.queueState.deadMessages, 1);
  assert.ok(
    !JSON.stringify(restoreReceipt).includes(deadSecretSentinel),
    "restore receipt must never expose dead-letter contents",
  );
  // Inert dead letter remains preserved on disk in stateRoots.jobs!
  {
    const qVerify = new DatabaseSync(jobsQueueSqlite, { readOnly: true });
    try {
      const deadRow = qVerify
        .prepare("SELECT key FROM _cf_KV WHERE key = 'd:dead-job-1'")
        .get() as { key: string } | undefined;
      assert.equal(deadRow?.key, "d:dead-job-1");
    } finally {
      qVerify.close();
    }
  }
  assert(
    restoreReceipt.postUpgradeAddedObjects.some(
      (o) =>
        o.relativePath === "r2:dance/submissions/dance-sub-1/private-video.mp4",
    ),
  );
  assert.equal(restoreReceipt.postUpgradeObjectsRetainedOnDisk, true);

  // Preserved successor snapshot retains rewound post-upgrade Dance DB rows!
  const preservedManifest = await readPrivateJSON<{
    databaseFiles: Array<{ backupRelPath: string; kind: string }>;
    controlFiles: Array<{ label: string; backupRelPath: string; sha256: string }>;
  }>(
    join(
      restoreReceipt.preservedSuccessorDir,
      "web2-preserved-successor.json",
    ),
  );
  assert.equal(
    await readFile(appendIngressConfigPath, "utf8"),
    legacyAppendGen1Ingress,
    "restore-backup must restore prior gen-1 ingress.Caddyfile byte-for-byte",
  );
  const preservedIngressEntry = preservedManifest.controlFiles.find(
    (entry) => entry.label === "ingressCaddyfile",
  );
  assert(
    preservedIngressEntry,
    "preserved successor snapshot must record successor ingress.Caddyfile",
  );
  assert.equal(
    await readFile(
      join(
        restoreReceipt.preservedSuccessorDir,
        preservedIngressEntry.backupRelPath,
      ),
      "utf8",
    ),
    expectedAppendSuccessorIngress,
  );
  const preservedAppDb = preservedManifest.databaseFiles.find(
    (entry) => entry.kind === "sqlite",
  )!;
  const preservedSql = new DatabaseSync(
    join(restoreReceipt.preservedSuccessorDir, preservedAppDb.backupRelPath),
    { readOnly: true },
  );
  try {
    const danceCtx = preservedSql
      .prepare("SELECT revision FROM dance_host_context WHERE community_id=?")
      .get(f.input.config.communityId) as { revision: number } | undefined;
    assert.equal(
      danceCtx?.revision,
      3,
      "preserved successor snapshot after W1 pre-swap re-observation must retain intervening revision=3 write",
    );
  } finally {
    preservedSql.close();
  }

  // Service boot entry restored back to gen-1!
  const bootRestored = await resolveWeb2ServiceBootCommand(serviceConfigPath);
  assert.equal(bootRestored.releaseRoot, f.dirs.gen1Release);

  // Restored gen-1 serves original session, profile, song, proof, and 206 audio!
  const restoredClient = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/.well-known/pirate-client.json",
  });
  assert.equal(restoredClient.status, 200);
  assert.deepEqual(JSON.parse(restoredClient.body.toString("utf8")).mirrors, []);
  const restoredAudio = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: `/api/public/posts/${f.postId}/audio`,
    headers: { range: "bytes=0-1023" },
  });
  assert.equal(restoredAudio.status, 206);
  assert.equal(hash(restoredAudio.body), preAudioRange0Sha);
  const restoredSess = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/api/session",
    headers: { cookie: f.sessionCookie },
  });
  assert.equal(restoredSess.status, 200);
  assert.equal(
    JSON.parse(restoredSess.body.toString("utf8")).authorId,
    f.gen1Session.authorId,
  );

  // --- Part F: Repeated idempotent restore returns idempotentReplay: true with ZERO mutations ---
  const countsBeforeRepeat = (await f.docker.readState()).counts;
  const repeatRes = await runOperatorCli(appendCliPath, "restore-backup");
  assert.equal(repeatRes.exitCode, 0, repeatRes.stderr);
  const repeatOutcome = JSON.parse(
    repeatRes.stdout.trim(),
  ) as Web2RestoreOutcome;
  assert.equal(repeatOutcome.restored, true);
  assert.equal(repeatOutcome.idempotentReplay, true);
  assert.deepEqual((await f.docker.readState()).counts, countsBeforeRepeat);

  // Mismatched repeat restore digest MUST fail closed!
  const badRepeatRes = await runOperatorCli(appendCliPath, "restore-backup", [
    "--expected-manifest-sha256",
    "9".repeat(64),
  ]);
  assert.notEqual(badRepeatRes.exitCode, 0);
  assert.match(badRepeatRes.stderr, /web2_restore_backup_binding_mismatch/);
});

test("successor-only serviceSpeech boot promotion authenticates signed managedInputsFile, validates custody and bootstrap contract pre-stop, promotes 17->18 backend.json, and pins digest across replay", async (t) => {
  const f = await createDisposableInstallationFixture(t);
  const serviceDir = join(f.root, "speech-service-boot");
  const serviceSecretsDir = join(serviceDir, "service-secrets");
  const serviceWizardDir = join(f.root, "speech-boot-wizard");
  const serviceNonceDir = join(f.root, "speech-boot-nonces");
  const vaultKeysDir = join(f.root, "durable-vault-keys");
  const speechAgentDir = join(f.root, "speech-key-agent");
  const speechAgentOpDir = join(f.root, "speech-key-agent-op");
  const speechSigningDir = join(f.root, "speech-web2-signing");
  await mkdir(serviceSecretsDir, { recursive: true, mode: 0o700 });
  await chmod(serviceDir, 0o700);
  await mkdir(serviceWizardDir, { recursive: true, mode: 0o700 });
  await mkdir(serviceNonceDir, { recursive: true, mode: 0o700 });
  await mkdir(vaultKeysDir, { recursive: true, mode: 0o700 });
  await mkdir(speechAgentDir, { recursive: true, mode: 0o700 });
  await mkdir(speechAgentOpDir, { recursive: true, mode: 0o700 });
  await mkdir(speechSigningDir, { recursive: true, mode: 0o700 });

  const mediaKeyPath = join(vaultKeysDir, "media-vault-v1.key");
  const speechKeyPath = join(vaultKeysDir, "speech-vault-v1.key");
  const speechKeyV2Path = join(vaultKeysDir, "speech-vault-v2.key");
  await writeFile(mediaKeyPath, randomBytes(32), { mode: 0o400 });
  await writeFile(speechKeyPath, randomBytes(32), { mode: 0o400 });
  await writeFile(speechKeyV2Path, randomBytes(32), { mode: 0o400 });

  // Build a REAL signed outer InstalledWeb2ManagedServiceInputs wrapping a REAL signed inner
  // ManagedPublishingRegistration (with distinct managed custody & bearer refs).
  const managedServicePair = generateKeyPairSync("ed25519");
  const managedServiceKey = managedServicePair.privateKey.export({ format: "der", type: "pkcs8" });
  const managedServiceTrust: TrustAnchor = {
    keyId: "managed-service-issuer-v1",
    spki: managedServicePair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const managedCustodyBase = {
    keyReference: "managed-publisher-custody",
    generation: 1,
    installationId: f.installationId,
    publisher: f.grantScope.publisher,
  };
  const rawTx = "0x02f801" as Hex;
  const managedRegistrationBody: ManagedPublishingRegistration = {
    schema: "pirate.managed-publishing-registration/1",
    issuerKeyId: managedServiceTrust.keyId,
    admissionReference: "upgrade-fixture-admission",
    serviceOrigin: f.deployment.managedOrigin,
    scope: f.grantScope,
    grant: f.ownerGrant,
    deployment: f.deployment,
    configurationSha256: hashJson(f.input.config) as Hex,
    registrationOriginal: {
      plan: { schema: "pirate.test-plan/1" },
      rawTransaction: rawTx,
      transactionHash: keccak256(rawTx),
    },
    custody: {
      ...managedCustodyBase,
      custodyBindingDigest: hashJson(managedCustodyBase) as Hex,
    },
    credential: {
      keyReference: "managed-publishing-bearer",
      generation: 1,
      sha256: hashText("fixture-managed-publishing-bearer-token-32bytes") as Hex,
    },
    moderation: {
      budgetPeriod: "daily",
      requestCap: 25,
    },
  };
  const signedManagedRegistration = signRecord(
    managedRegistrationBody,
    managedServiceTrust,
    managedServiceKey,
  );
  const managedInputsBody: InstalledWeb2ManagedServiceInputs = {
    schema: "pirate.linux-web2-managed-service-inputs/1",
    installationId: f.installationId,
    serviceTrust: managedServiceTrust,
    registration: signedManagedRegistration,
    publisherPolicy: f.policyDoc,
  };
  const signedManagedInputs = signRecord(managedInputsBody, f.trust, f.signingKey);
  const managedInputsPath = join(serviceSecretsDir, "managed-inputs.json");
  await writeFile(managedInputsPath, canonical(signedManagedInputs) + "\n", { mode: 0o600 });

  // Start an independent successor key agent on its own socket/lease while gen-1 keeps running!
  const speechAgentSocket = join(speechAgentDir, "agent.sock");
  const speechAuthBytes = randomBytes(32);
  const speechAuthFile = join(speechAgentDir, "agent.auth");
  await writeFile(speechAuthFile, speechAuthBytes, { mode: 0o600 });
  const speechSigningKeyFile = join(vaultKeysDir, "runtime-issuer.pkcs8");
  await writeFile(speechSigningKeyFile, f.signingKey, { mode: 0o400 });
  const speechGen2BootstrapFile = join(vaultKeysDir, "gen2-bootstrap.json");
  await writeFile(
    speechGen2BootstrapFile,
    JSON.stringify(f.gen2Bootstrap) + "\n",
    { mode: 0o600 },
  );
  const selfIdentity = await processIdentity(process.pid);
  assert(selfIdentity);
  const speechAgentLease = await acquireOperation(
    speechAgentOpDir,
    "successor-speech-agent",
    f.installationId,
    { kind: "test-speech-agent" },
    selfIdentity.pidNamespace,
  );
  const successorAgent = await startManagedKeyAgent({
    directory: speechAgentDir,
    socket: speechAgentSocket,
    installationId: f.installationId,
    authenticationKey: speechAuthBytes,
    lease: speechAgentLease,
    keys: [
      { ref: "media-vault", generation: 1, path: mediaKeyPath, bytes: 32 },
      { ref: "speech-vault-v1", generation: 1, path: speechKeyPath, bytes: 32 },
      { ref: "speech-vault-v2", generation: 1, path: speechKeyV2Path, bytes: 32 },
    ],
    signingKeyFile: speechSigningKeyFile,
    trust: f.trust,
    permittedProfileDigests: new Set<string>(),
    web2Signing: {
      directory: speechSigningDir,
      admissions: [
        {
          purpose: "full-release",
          generation: 2,
          bootstrapFile: speechGen2BootstrapFile,
          durableScope: f.durableScope,
        },
        {
          purpose: "application-release",
          generation: 2,
          bootstrapFile: speechGen2BootstrapFile,
          durableScope: f.durableScope,
        },
        {
          purpose: "host-admission",
          generation: 2,
          hostFingerprint: f.gen2Approval.hostFingerprint,
          releaseArtifactDigest: f.gen2Bootstrap.body.artifactDigest,
          targetDigest: f.gen2TargetDigest,
        },
        {
          purpose: "install-plan",
          generation: 2,
          durableScope: f.durableScope,
          hostFingerprint: f.gen2Approval.hostFingerprint,
          releaseArtifactDigest: f.gen2Bootstrap.body.artifactDigest,
          releaseSourceDigest: f.gen2Bootstrap.body.sourceDigest,
          targetDigest: f.gen2TargetDigest,
          registeredPlan: {
            currentAdmissionFile: join(f.dirs.plan, "web2-upgrade-admission.json"),
            boundRuntimeFile: join(f.dirs.plan, "web2-upgrade-bound-runtime.json"),
            registrationAuthority: f.gen1OriginalPlanBody.registrationAuthority,
          },
        },
      ],
    },
    capturedRoots: [f.dirs.plan, f.dirs.database, f.dirs.objects],
  });
  let speechClient: Awaited<ReturnType<typeof createManagedKeyClient>> | undefined;
  const extraFrozenReleaseDirs: string[] = [];
  try {

  // Verify gen-1 HTTP endpoint stays completely undisturbed while the second agent runs!
  const gen1Check = await httpsCall({
    port: f.upstreamPort,
    ca: f.upstreamCa,
    serverName: f.upstreamServerName,
    host: f.originHost,
    path: "/.well-known/pirate-client.json",
  });
  assert.equal(gen1Check.status, 200);

  const frontPort = await reserveLoopbackPort();
  const innerPort = await reserveLoopbackPort();
  const serviceConfigPath = join(serviceDir, "web2-local-installation.json");
  const runtimeProfilePath = join(serviceDir, "web2-runtime-profile.json");
  const backendConfigPath = join(serviceSecretsDir, "backend.json");
  const {
    schema: _ds,
    name: _dn,
    origin: _do,
    planId: _dp,
    directoryProfile: _ddp,
    ...wizardDeployment
  } = f.deployment;
  await writeFile(
    runtimeProfilePath,
    JSON.stringify({
      schema: "pirate.linux-web2-runtime/1",
      installationId: f.installationId,
      backendConfigurationFile: join(f.dirs.gen1Release, "source/backend.ts"),
      wizardDirectory: serviceWizardDir,
      pairingNonceDirectory: serviceNonceDir,
      frontPort,
      innerPort,
    }) + "\n",
    { mode: 0o600 },
  );
  await writeFile(
    serviceConfigPath,
    JSON.stringify({
      schema: "pirate.web2-local-installation/1",
      release: f.gen1Bootstrap,
      trust: f.trust,
      runtimeProfileFile: runtimeProfilePath,
    }) + "\n",
    { mode: 0o600 },
  );
  // Prior gen-1 backend.json has EXACTLY the 17 old keys (media, NO speech)!
  await writeFile(
    backendConfigPath,
    JSON.stringify({
      schema: "pirate.production-web2-bootstrap/1",
      installationId: f.installationId,
      controlDirectory: f.dirs.control,
      bootstrap: f.gen1Bootstrap,
      trust: f.trust,
      bindingPolicy: f.priorPolicy,
      keyAuthenticationFile: speechAuthFile,
      keyAgent: { socket: speechAgentSocket, web2SigningDirectory: speechSigningDir },
      managedInputsFile: managedInputsPath,
      managedInputsTrust: f.trust,
      rpcTransportUrl: f.hosted.proxyUrl,
      signingOrigin: f.origin,
      wizardDirectory: serviceWizardDir,
      media: { keyRef: "media-vault", keyGeneration: 1 },
      dns: { serverIpv4: "127.0.0.1" },
      canonicalIngress: { port: f.ingress.httpsPort, caFile: f.ingressTlsCertFile },
      wizard: {
        notice: "Speech boot promotion test",
        deployment: wizardDeployment,
        configuration: {
          operatorPayments: f.input.config.operatorPayments,
          signingKeyId: f.input.config.feed.signingKeyId,
          policies: f.input.config.policies,
        },
        policy: f.policyDoc,
      },
    }) + "\n",
    { mode: 0o600 },
  );

  const sessionCookieFile = join(f.root, "speech-session.txt");
  await writeFile(sessionCookieFile, f.sessionCookie + "\n", { mode: 0o600 });
  const stopsBefore = (await f.docker.readState()).counts.stop;

  const makeSpeechCfg = async (name: string, extra: Partial<Web2UpgradeOperationConfiguration>) => {
    const p = join(f.root, name);
    await f.writeCliConfig(
      {
        keyAuthenticationFile: speechAuthFile,
        keyAgent: { socket: speechAgentSocket, web2SigningDirectory: speechSigningDir },
        serviceConfigurationFile: serviceConfigPath,
        readback: { sessionCookieFile, expectedSessionAuthorId: f.gen1Session.authorId, timeoutMs: 25_000 },
        ...extra,
      },
      p,
    );
    return p;
  };

  // 0. Omitting serviceSpeech on 17-key gen-1 backend.json fails closed pre-stop (0 stops).
  const missingSpeechRes = await runOperatorCli(
    await makeSpeechCfg("upgrade-speech-omitted.json", {}),
    "upgrade",
  );
  assert.notEqual(missingSpeechRes.exitCode, 0);
  assert.match(missingSpeechRes.stderr, /web2_upgrade_service_speech_required/);
  assert.equal((await f.docker.readState()).counts.stop, stopsBefore);

  // 1. Reusing media.keyRef, policy publisherCustody, managed custody, or managed bearer
  //    ALL fail closed pre-stop with 0 container stops!
  for (const [label, keyRef] of [
    ["media", "media-vault"],
    ["policy-publisher", "publisher-signing-key"],
    ["managed-custody", "managed-publisher-custody"],
    ["managed-bearer", "managed-publishing-bearer"],
  ] as const) {
    const res = await runOperatorCli(
      await makeSpeechCfg(`upgrade-speech-reuse-${label}.json`, {
        serviceSpeech: { keyRef, keyGeneration: 1 },
      }),
      "upgrade",
    );
    assert.notEqual(res.exitCode, 0, `expected refusal for ${label}`);
    assert.match(res.stderr, /web2_upgrade_service_speech_key_ref_reused/);
    assert.equal((await f.docker.readState()).counts.stop, stopsBefore);
  }

  // 2. Tampered/unverifiable managedInputsFile (both outer and inner signatures) fails closed pre-stop (0 stops)!
  await writeFile(
    managedInputsPath,
    canonical({ ...signedManagedInputs, signature: "AA==" }) + "\n",
    { mode: 0o600 },
  );
  const speechJournalPath = join(f.dirs.plan, "web2-upgrade-journal.json");
  const tamperedOuterRes = await runOperatorCli(
    await makeSpeechCfg("upgrade-speech-tampered-outer-managed.json", {
      serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
    }),
    "upgrade",
  );
  await assertCliRefusal({
    label: "speech-tampered-outer-managed-inputs",
    result: tamperedOuterRes,
    expectedErrorId: "record_signature_encoding",
    journalPath: speechJournalPath,
    expectedJournalPhase: null,
  });
  assert.equal((await f.docker.readState()).counts.stop, stopsBefore);

  const tamperedInnerInputs = signRecord(
    {
      ...managedInputsBody,
      registration: { ...signedManagedRegistration, signature: "AA==" },
    },
    f.trust,
    f.signingKey,
  );
  await writeFile(managedInputsPath, canonical(tamperedInnerInputs) + "\n", { mode: 0o600 });
  const tamperedInnerRes = await runOperatorCli(
    await makeSpeechCfg("upgrade-speech-tampered-inner-managed.json", {
      serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
    }),
    "upgrade",
  );
  await assertCliRefusal({
    label: "speech-tampered-inner-managed-inputs",
    result: tamperedInnerRes,
    expectedErrorId: "record_signature_encoding",
    journalPath: speechJournalPath,
    expectedJournalPhase: null,
  });
  assert.equal((await f.docker.readState()).counts.stop, stopsBefore);

  // 2b. Present JSON null or false in managedInputsFile MUST fail closed pre-stop (0 stops)!
  for (const [label, literal] of [
    ["null", "null\n"],
    ["false", "false\n"],
  ] as const) {
    await writeFile(managedInputsPath, literal, { mode: 0o600 });
    const badLiteralRes = await runOperatorCli(
      await makeSpeechCfg(`upgrade-speech-managed-${label}.json`, {
        serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
      }),
      "upgrade",
    );
    await assertCliRefusal({
      label: `speech-managed-inputs-${label}`,
      result: badLiteralRes,
      expectedErrorId: "record_issuer_mismatch",
      journalPath: speechJournalPath,
      expectedJournalPhase: null,
    });
    assert.equal((await f.docker.readState()).counts.stop, stopsBefore);
  }

  // 2c. ENOENT managedInputsFile when successorPolicy omits publisherCustody (even if priorPolicy
  //     carries publisherCustody!) MUST fail closed pre-stop with web2_upgrade_managed_inputs_unavailable (0 stops)!
  await rm(managedInputsPath, { force: true });
  const { publisherCustody: _removedSuccessorCustody, ...successorBodyWithoutCustody } =
    f.successorPolicy.body;
  const successorWithoutCustody = signRecord(
    successorBodyWithoutCustody,
    f.trust,
    f.signingKey,
  );
  const missingRequiredManagedRes = await runOperatorCli(
    await makeSpeechCfg("upgrade-speech-missing-required-managed.json", {
      successorPolicy: successorWithoutCustody,
      serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
    }),
    "upgrade",
  );
  assert.notEqual(missingRequiredManagedRes.exitCode, 0);
  assert.match(missingRequiredManagedRes.stderr, /web2_upgrade_managed_inputs_unavailable/);
  assert.equal((await f.docker.readState()).counts.stop, stopsBefore);
  await writeFile(managedInputsPath, canonical(signedManagedInputs) + "\n", { mode: 0o600 });

  const rebindSuccessorPolicyReleaseRoot = (
    relDir: string,
    relBoot: SignedRecord<Web2BootstrapRelease>,
  ) => {
    const oldRoot = f.dirs.gen2Release;
    const swap = (s: string) => (s.startsWith(oldRoot) ? relDir + s.slice(oldRoot.length) : s);
    return signRecord(
      {
        ...f.successorPolicy.body,
        bootstrapArtifactDigest: relBoot.body.artifactDigest,
        bootstrapSourceDigest: relBoot.body.sourceDigest,
        graph: {
          ...f.successorPolicy.body.graph,
          releaseRoot: relDir,
          schemaPath: join(relDir, "workerd.capnp"),
          migrationPlanFile: join(relDir, "migration-plan.json"),
        },
        target: {
          ...f.successorPolicy.body.target,
          allowedReadOnlyRoots: f.successorPolicy.body.target.allowedReadOnlyRoots.map(swap),
          containers: f.successorPolicy.body.target.containers.map((c) => ({
            ...c,
            argv: c.argv.map(swap),
            mounts: c.mounts.map((m) => ({
              ...m,
              source: swap(m.source),
              target: swap(m.target),
            })),
          })),
        },
      },
      f.trust,
      f.signingKey,
    );
  };

  // 2d. Mismatched signed successor web2-production-bootstrap.ts digest (e.g. a 17-key-only
  //     successor release!) MUST fail closed pre-stop with web2_upgrade_successor_bootstrap_module_mismatch (0 stops)!
  const mismatchedSuccessorDir = join(f.root, "release-gen2-17only");
  extraFrozenReleaseDirs.push(mismatchedSuccessorDir);
  const mismatchedSuccessorBootstrap = await createImmutableReleaseTree(
    mismatchedSuccessorDir,
    GEN2_SOURCE_HEAD,
    f.gen2Bootstrap.body.sourceTree,
    f.gen2Bootstrap.body.imageId,
    f.gen2MigrationPlan,
    "gen1", // omits current web2-production-bootstrap.ts -> mismatched digest!
    f.trust,
    f.signingKey,
  );
  const mismatchedSuccessorPolicy = rebindSuccessorPolicyReleaseRoot(
    mismatchedSuccessorDir,
    mismatchedSuccessorBootstrap,
  );
  const mismatchedBootstrapRes = await runOperatorCli(
    await makeSpeechCfg("upgrade-speech-mismatched-successor-bootstrap.json", {
      successorBootstrap: mismatchedSuccessorBootstrap,
      successorPolicy: mismatchedSuccessorPolicy,
      serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
    }),
    "upgrade",
  );
  assert.notEqual(mismatchedBootstrapRes.exitCode, 0);
  assert.match(
    mismatchedBootstrapRes.stderr,
    /web2_upgrade_successor_bootstrap_module_mismatch/,
  );
  assert.equal((await f.docker.readState()).counts.stop, stopsBefore);

  // 3. Missing key-agent row fails closed pre-stop via key-agent probe (0 stops)!
  const missingRowRes = await runOperatorCli(
    await makeSpeechCfg("upgrade-speech-missing-row.json", {
      serviceSpeech: { keyRef: "nonexistent-speech-ref", keyGeneration: 1 },
    }),
    "upgrade",
  );
  assert.notEqual(missingRowRes.exitCode, 0);
  assert.match(missingRowRes.stderr, /key_ref_denied|key_channel_incomplete/);
  assert.equal((await f.docker.readState()).counts.stop, stopsBefore);

  // 3b. Pre-speech prior release (ships web2-production-bootstrap.ts WITHOUT
  //     community-speech-bootstrap.ts) MUST refuse speech injected into prior backend.json (0 stops)!
  const originalBackendText = await readFile(backendConfigPath, "utf8");
  const originalBackendObj = JSON.parse(originalBackendText) as Record<string, unknown>;
  const preSpeechPriorBootstrap = signRecord(
    {
      ...f.gen1Bootstrap.body,
      files: {
        ...f.gen1Bootstrap.body.files,
        "source/deploy/linux/web2-production-bootstrap.ts": "a".repeat(64),
      },
    },
    f.trust,
    f.signingKey,
  );
  await writeFile(
    backendConfigPath,
    JSON.stringify({
      ...originalBackendObj,
      bootstrap: preSpeechPriorBootstrap,
      speech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
    }) + "\n",
    { mode: 0o600 },
  );
  const preSpeechInjectedRes = await runOperatorCli(
    await makeSpeechCfg("upgrade-speech-injected-into-pre-speech-prior.json", {}),
    "upgrade",
  );
  assert.notEqual(preSpeechInjectedRes.exitCode, 0);
  assert.match(preSpeechInjectedRes.stderr, /web2_upgrade_service_boot_entry_mismatch/);
  assert.equal((await f.docker.readState()).counts.stop, stopsBefore);

  // 3c. Inherited speech from an 18-key speech-capable prior (CLI omits serviceSpeech)
  //     MUST pin effectiveServiceSpeechDigest in the journal so altering speech before resume
  //     fails closed with web2_upgrade_journal_conflict!
  await writeFile(
    backendConfigPath,
    JSON.stringify({
      ...originalBackendObj,
      speech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
    }) + "\n",
    { mode: 0o600 },
  );
  {
    const ctrl = await acquireWeb2ServiceControl(f.dirs.control, f.installationId);
    try {
      await assert.rejects(
        () =>
          executeWeb2StatePreservingUpgrade({
            lease: ctrl.lease,
            trust: f.trust,
            chain: f.chain,
            now: Date.now,
            priorPolicy: f.priorPolicy,
            successorBootstrap: f.gen2Bootstrap,
            successorPolicy: f.successorPolicy,
            controllerApproval: f.gen2Approval,
            serviceConfigurationFile: serviceConfigPath,
            readback: { sessionCookieFile, expectedSessionAuthorId: f.gen1Session.authorId, timeoutMs: 25_000 },
            onPhasePersisted: (phase) => {
              if (phase === "prepared") {
                throw new Error("injected_pause_for_inherited_speech_pin");
              }
            },
            signRelease: async (body) => signRecord(body, f.trust, f.signingKey),
            signApplicationRelease: async (body) => signRecord(body, f.trust, f.signingKey),
            signAdmission: async (body) => signRecord(body, f.trust, f.signingKey),
            signProfile: async (body) => signRecord(body, f.trust, f.signingKey),
          }),
        /injected_pause_for_inherited_speech_pin/,
      );
    } finally {
      await ctrl.closeControl();
    }
  }
  const pausedJournal = JSON.parse(
    await readFile(join(f.dirs.plan, "web2-upgrade-journal.json"), "utf8"),
  ) as Web2UpgradeJournal;
  assert.equal(
    pausedJournal.serviceSpeechDigest,
    canonicalDigest({ keyRef: "speech-vault-v1", keyGeneration: 1 }),
  );
  // Altering the inherited speech ref before resume MUST fail closed with web2_upgrade_journal_conflict!
  await writeFile(
    backendConfigPath,
    JSON.stringify({
      ...originalBackendObj,
      speech: { keyRef: "speech-vault-v2", keyGeneration: 1 },
    }) + "\n",
    { mode: 0o600 },
  );
  const driftedInheritedRes = await runOperatorCli(
    await makeSpeechCfg("upgrade-speech-drifted-inherited.json", {}),
    "upgrade",
  );
  assert.notEqual(driftedInheritedRes.exitCode, 0);
  assert.match(driftedInheritedRes.stderr, /web2_upgrade_journal_conflict/);
  // Clean up paused journal & restore original 17-key gen-1 backend.json before full promotion.
  await rm(join(f.dirs.plan, "web2-upgrade-journal.json"), { force: true });
  await writeFile(backendConfigPath, originalBackendText, { mode: 0o600 });

  // 4. Full 17->18 promotion with distinct 32-byte speech-vault-v1 SUCCEEDS!
  const goodSpeechCfg = await makeSpeechCfg("upgrade-speech-good.json", {
    serviceSpeech: { keyRef: "speech-vault-v1", keyGeneration: 1 },
  });
  const goodRes = await runOperatorCli(goodSpeechCfg, "upgrade");
  assert.equal(goodRes.exitCode, 0, goodRes.stderr);

  const promotedBackend = await readPrivateJSON<Record<string, unknown>>(backendConfigPath, 16 * 1024 ** 2);
  assert.equal(Object.keys(promotedBackend).length, 18);
  assert.deepEqual(promotedBackend.speech, { keyRef: "speech-vault-v1", keyGeneration: 1 });
  // Directly passes the REAL successor production bootstrap validator!
  validateProductionWeb2BootstrapConfiguration(promotedBackend);
  assert.equal(
    canonicalDigest(promotedBackend.bootstrap),
    canonicalDigest(f.gen2Bootstrap),
  );
  const completedReceipt = JSON.parse(
    await readFile(join(f.dirs.plan, "web2-upgrade-completed.json"), "utf8"),
  ) as CompletedWeb2UpgradeReceipt;
  assert.equal(
    completedReceipt.serviceSpeechDigest,
    canonicalDigest({ keyRef: "speech-vault-v1", keyGeneration: 1 }),
  );

  // 4b. Open real community speech vault against the promoted backend.json + successor agent
  //     (provider API key stays unconfigured in vault until entered via Wizard).
  speechClient = await createManagedKeyClient({
    socket: speechAgentSocket,
    installationId: f.installationId,
    authenticationKey: Buffer.from(speechAuthBytes),
    lease: speechAgentLease,
    web2SigningDirectory: speechSigningDir,
  });
  const promotedSpeech = promotedBackend.speech as { keyRef: string; keyGeneration: number };
  const speechVault = await openCommunitySpeechVault({
    stateRoot: f.dirs.state,
    lease: speechAgentLease,
    channel: speechClient,
    keyRef: promotedSpeech.keyRef,
    keyGeneration: promotedSpeech.keyGeneration,
    installationId: f.installationId,
  });
  assert.equal(await speechVault.status(), null);

  // 5. Idempotent replay with matching serviceSpeech succeeds; altered serviceSpeech refuses!
  const replayOk = await runOperatorCli(goodSpeechCfg, "upgrade");
  assert.equal(replayOk.exitCode, 0, replayOk.stderr);
  const alteredReplayRes = await runOperatorCli(
    await makeSpeechCfg("upgrade-speech-altered-replay.json", {
      serviceSpeech: { keyRef: "speech-vault-v2", keyGeneration: 1 },
    }),
    "upgrade",
  );
  assert.notEqual(alteredReplayRes.exitCode, 0);
  assert.match(alteredReplayRes.stderr, /web2_upgrade_service_boot_entry_mismatch|web2_upgrade_completed_conflict/);

  // 6. Legacy completed receipt recovery (receipt written without serviceSpeechDigest)
  //    recovers cleanly offline when CLI omits serviceSpeech, while explicit mismatched
  //    serviceSpeech still refuses!
  const completedPath = join(f.dirs.plan, "web2-upgrade-completed.json");
  const savedCompletedText = await readFile(completedPath, "utf8");
  const { serviceSpeechDigest: _removedDigest, ...legacyCompletedObj } = JSON.parse(
    savedCompletedText,
  ) as CompletedWeb2UpgradeReceipt;
  await writeFile(completedPath, JSON.stringify(legacyCompletedObj) + "\n", { mode: 0o600 });
  const legacyOfflineCfg = join(f.root, "upgrade-speech-legacy-offline.json");
  await writeFile(
    legacyOfflineCfg,
    JSON.stringify({
      schema: "pirate.linux-web2-upgrade-operation/1",
      installationId: f.installationId,
      controlDirectory: f.dirs.control,
      trust: f.trust,
      priorPolicy: f.priorPolicy,
      successorBootstrap: f.gen2Bootstrap,
      successorPolicy: f.successorPolicy,
      controllerApproval: f.gen2Approval,
      rpcTransportUrl: "http://127.0.0.1:1/offline-unreachable",
      serviceConfigurationFile: serviceConfigPath,
      readback: { sessionCookieFile, expectedSessionAuthorId: f.gen1Session.authorId, timeoutMs: 25_000 },
    } satisfies Web2UpgradeOperationConfiguration) + "\n",
    { mode: 0o600 },
  );
  const legacyRecoverOk = await runOperatorCli(legacyOfflineCfg, "upgrade");
  assert.equal(legacyRecoverOk.exitCode, 0, legacyRecoverOk.stderr);

  // 7. True 17-key legacy successor backend.json (already pointing at successor bootstrap/policy
  //    without `speech`, plus legacy receipt without serviceSpeechDigest) MUST refuse with explicit
  //    web2_upgrade_legacy_17key_successor_boot_unsupported whether serviceSpeech is omitted or supplied!
  const savedPromotedBackendText = await readFile(backendConfigPath, "utf8");
  const { speech: _removedSpeech, ...legacy17SuccessorBackend } = JSON.parse(
    savedPromotedBackendText,
  ) as Record<string, unknown>;
  await writeFile(backendConfigPath, JSON.stringify(legacy17SuccessorBackend) + "\n", { mode: 0o600 });
  const legacy17OmittedRes = await runOperatorCli(legacyOfflineCfg, "upgrade");
  assert.notEqual(legacy17OmittedRes.exitCode, 0);
  assert.match(
    legacy17OmittedRes.stderr,
    /web2_upgrade_legacy_17key_successor_boot_unsupported/,
  );
  const legacy17WithSpeechRes = await runOperatorCli(goodSpeechCfg, "upgrade");
  assert.notEqual(legacy17WithSpeechRes.exitCode, 0);
  assert.match(
    legacy17WithSpeechRes.stderr,
    /web2_upgrade_legacy_17key_successor_boot_unsupported/,
  );

  // 8. Closed-world legacy 17-key allowlist:
  //    - Known optional-speech ff43d8cf digest (3399cb94...) is admitted;
  //    - Required-speech f56d5ef3 digest (0eecfc62956d1940d2597366aaa751bceda0acff16403424360a4b8555c07bcf),
  //      current HEAD digest, mismatched files/sourceHashes, and omitted bootstrap MUST refuse!
  const F56D5EF3_BOOTSTRAP_SHA256 =
    "0eecfc62956d1940d2597366aaa751bceda0acff16403424360a4b8555c07bcf";
  const FF43D8CF_BOOTSTRAP_SHA256 =
    "3399cb94171f87cc36460524fa8f9209842aeeade45280b387d1b19de29a8fe4";
  assert.equal(
    isKnownLegacy17KeyCompatibleBootstrapRelease({
      files: { "source/deploy/linux/web2-production-bootstrap.ts": FF43D8CF_BOOTSTRAP_SHA256 },
      sourceHashes: { "deploy/linux/web2-production-bootstrap.ts": FF43D8CF_BOOTSTRAP_SHA256 },
    }),
    true,
  );
  assert.equal(
    isKnownLegacy17KeyCompatibleBootstrapRelease({
      files: { "source/deploy/linux/web2-production-bootstrap.ts": F56D5EF3_BOOTSTRAP_SHA256 },
      sourceHashes: { "deploy/linux/web2-production-bootstrap.ts": F56D5EF3_BOOTSTRAP_SHA256 },
    }),
    false,
  );
  assert.equal(
    isKnownLegacy17KeyCompatibleBootstrapRelease({
      files: { "source/deploy/linux/web2-production-bootstrap.ts": FF43D8CF_BOOTSTRAP_SHA256 },
      sourceHashes: { "deploy/linux/web2-production-bootstrap.ts": F56D5EF3_BOOTSTRAP_SHA256 },
    }),
    false,
  );
  assert.equal(
    isKnownLegacy17KeyCompatibleBootstrapRelease({ files: {}, sourceHashes: {} }),
    false,
  );

  // 8b. End-to-end CLI replay checks on 17-key already-promoted successor configs:
  const savedLocalText = await readFile(serviceConfigPath, "utf8");
  const savedProfileText = await readFile(runtimeProfilePath, "utf8");
  const savedUpgradeText = await readFile(join(f.dirs.plan, "web2-upgrade.json"), "utf8");
  const run17KeyReplayCase = async (
    tag: string,
    overrideBootstrapBytes?: Uint8Array,
  ) => {
    const relDir = join(f.root, `release-gen2-${tag}`);
    extraFrozenReleaseDirs.push(relDir);
    const relBoot = await createImmutableReleaseTree(
      relDir,
      GEN2_SOURCE_HEAD,
      f.gen2Bootstrap.body.sourceTree,
      f.gen2Bootstrap.body.imageId,
      f.gen2MigrationPlan,
      "gen1",
      f.trust,
      f.signingKey,
      overrideBootstrapBytes,
    );
    const relPol = rebindSuccessorPolicyReleaseRoot(relDir, relBoot);
    await writeFile(
      backendConfigPath,
      JSON.stringify({ ...legacy17SuccessorBackend, bootstrap: relBoot, bindingPolicy: relPol }) + "\n",
      { mode: 0o600 },
    );
    await writeFile(
      runtimeProfilePath,
      JSON.stringify({
        ...(JSON.parse(savedProfileText) as Record<string, unknown>),
        backendConfigurationFile: join(relDir, "source/backend.ts"),
      }) + "\n",
      { mode: 0o600 },
    );
    await writeFile(
      serviceConfigPath,
      JSON.stringify({
        ...(JSON.parse(savedLocalText) as Record<string, unknown>),
        release: relBoot,
      }) + "\n",
      { mode: 0o600 },
    );
    const td = web2TargetDigest(
      relPol.body.target,
      relPol.body.ingress,
      relPol.body.nativeRuntimeDirectory,
    );
    const appr = await f.signControllerApproval(
      2,
      relBoot.body.artifactDigest as Hex,
      relBoot.body.sourceDigest as Hex,
      td,
    );
    const compObj: CompletedWeb2UpgradeReceipt = {
      ...legacyCompletedObj,
      successorBootstrapDigest: canonicalDigest(relBoot),
      successorPolicyDigest: canonicalDigest(relPol),
      controllerApprovalDigest: canonicalDigest(appr),
      targetDigest: td,
    };
    await writeFile(completedPath, JSON.stringify(compObj) + "\n", { mode: 0o600 });
    const cfgP = join(f.root, `upgrade-speech-${tag}-offline.json`);
    await writeFile(
      cfgP,
      JSON.stringify({
        schema: "pirate.linux-web2-upgrade-operation/1",
        installationId: f.installationId,
        controlDirectory: f.dirs.control,
        trust: f.trust,
        priorPolicy: f.priorPolicy,
        successorBootstrap: relBoot,
        successorPolicy: relPol,
        controllerApproval: appr,
        rpcTransportUrl: "http://127.0.0.1:1/offline-unreachable",
        serviceConfigurationFile: serviceConfigPath,
        readback: { sessionCookieFile, expectedSessionAuthorId: f.gen1Session.authorId, timeoutMs: 25_000 },
      } satisfies Web2UpgradeOperationConfiguration) + "\n",
      { mode: 0o600 },
    );
    return runOperatorCli(cfgP, "upgrade");
  };

  // Unidentifiable synthetic 17-key successor (omits web2-production-bootstrap.ts) MUST fail closed!
  const unknown17Res = await run17KeyReplayCase("unknown17", undefined);
  assert.notEqual(unknown17Res.exitCode, 0);
  assert.match(unknown17Res.stderr, /web2_upgrade_legacy_17key_successor_boot_unsupported/);

  // When running inside a git checkout, also replay with actual git historical bytes for
  // ff43d8cf (known optional-speech -> exits 0, preserves 17-key backend untouched) and
  // f56d5ef3 (required-speech 0eecfc62... -> refuses with legacy_17key_successor_boot_unsupported)!
  const readHistoricalBootstrap = async (rev: string): Promise<Uint8Array | null> => {
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["show", `${rev}:deploy/linux/web2-production-bootstrap.ts`],
        { encoding: "buffer", maxBuffer: 2 * 1024 * 1024 },
      );
      return new Uint8Array(stdout);
    } catch {
      return null;
    }
  };
  const ff43Bytes = await readHistoricalBootstrap("ff43d8cf");
  if (ff43Bytes && hash(ff43Bytes) === FF43D8CF_BOOTSTRAP_SHA256) {
    const ff43ReplayRes = await run17KeyReplayCase("ff43d8cf17", ff43Bytes);
    assert.equal(ff43ReplayRes.exitCode, 0, ff43ReplayRes.stderr);
    const ff43BackendAfter = await readPrivateJSON<Record<string, unknown>>(backendConfigPath, 16 * 1024 ** 2);
    assert.equal(Object.keys(ff43BackendAfter).length, 17);
    assert.equal(Object.hasOwn(ff43BackendAfter, "speech"), false);
  }
  const f56dBytes = await readHistoricalBootstrap("f56d5ef3");
  if (f56dBytes && hash(f56dBytes) === F56D5EF3_BOOTSTRAP_SHA256) {
    const f56dReplayRes = await run17KeyReplayCase("f56d5ef317", f56dBytes);
    assert.notEqual(f56dReplayRes.exitCode, 0);
    assert.match(f56dReplayRes.stderr, /web2_upgrade_legacy_17key_successor_boot_unsupported/);
  }

  await writeFile(backendConfigPath, savedPromotedBackendText, { mode: 0o600 });
  await writeFile(runtimeProfilePath, savedProfileText, { mode: 0o600 });
  await writeFile(serviceConfigPath, savedLocalText, { mode: 0o600 });
  await writeFile(join(f.dirs.plan, "web2-upgrade.json"), savedUpgradeText, { mode: 0o600 });
  await writeFile(completedPath, savedCompletedText, { mode: 0o600 });
  } finally {
    speechClient?.dispose();
    await successorAgent.close().catch(() => {});
    await speechAgentLease.release().catch(() => {});
    for (const d of extraFrozenReleaseDirs) await restoreWritable(d);
  }
});

test("extractNonSecretErrorId parses exception headers and supported errno without echoing misleading filenames or stack frames", async (t) => {
  const probeDir = await mkdtemp(join(tmpdir(), "pirate-web2-errid-probe-"));
  await chmod(probeDir, 0o700);
  t.after(() => rm(probeDir, { recursive: true, force: true }));

  // 1. Live operator CLI probes against three deliberately absent filenames in status mode:
  //    all must report ENOENT and never echo or misidentify a filename as a refusal ID.
  for (const filename of [
    "missing.json",
    "private_example_identifier.json",
    "backend_command_failed_or_custody_uncertain.json",
  ]) {
    const res = await runOperatorCli(join(probeDir, filename), "status");
    assert.notEqual(res.exitCode, 0, `expected ENOENT exit for ${filename}`);
    assert.equal(
      extractNonSecretErrorId(res.stderr),
      "ENOENT",
      `misleading filename ${filename} must parse strictly as ENOENT`,
    );
  }

  // 2. Real assertion and structured domain error headers retain only their known-safe IDs.
  const realAssertionStderr = [
    "/repo/deploy/linux/backend-command.ts:147",
    '    assert(!facts.custodyUncertain, "backend_command_failed_or_custody_uncertain");',
    "    ^",
    "",
    "AssertionError [ERR_ASSERTION]: backend_command_failed_or_custody_uncertain",
    "    at runCommand (file:///repo/deploy/linux/backend-command.ts:147:5)",
    "  generatedMessage: false,",
    "  code: 'ERR_ASSERTION',",
  ].join("\n");
  assert.equal(
    extractNonSecretErrorId(realAssertionStderr),
    "backend_command_failed_or_custody_uncertain",
  );

  const realDomainStderr = [
    "Error [web2_installation_review_changed]: web2_installation_review_changed",
    "    at checkRegisteredInstallApproval (file:///repo/deploy/linux/web2-installation-reselection.ts:55:3)",
    "  code: 'web2_installation_review_changed',",
    "  status: 409,",
  ].join("\n");
  assert.equal(
    extractNonSecretErrorId(realDomainStderr),
    "web2_installation_review_changed",
  );

  // 3. Source snippets, paths, stack frames, and unrecognized tokens return the fixed fallback.
  const sourceSnippetOnly = [
    "/repo/deploy/linux/backend-command.ts:147",
    '    assert(cond, "backend_command_failed_or_custody_uncertain");',
    "    ^",
    "",
    "Error: unexpected crash reading /tmp/backend_command_failed_or_custody_uncertain.json",
    "    at backend_command_failed_or_custody_uncertain (file:///tmp/private_example_identifier.ts:1:1)",
  ].join("\n");
  assert.equal(extractNonSecretErrorId(sourceSnippetOnly), "unknown_cli_error");

  const unknownIdentifierHeader = [
    "AssertionError [ERR_ASSERTION]: private_example_identifier",
    "    at check (file:///tmp/test.ts:1:1)",
    "  code: 'ERR_ASSERTION',",
  ].join("\n");
  assert.equal(
    extractNonSecretErrorId(unknownIdentifierHeader),
    "unknown_cli_error",
  );

  assert.equal(extractNonSecretErrorId(""), "unknown_cli_error");
});
