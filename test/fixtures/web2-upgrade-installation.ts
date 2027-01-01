// Disposable populated Linux Web2 installation for offline upgrade tests: a real
// out-of-process TLS container with persisted D1/R2, a real managed key agent and
// the supported operator CLI, over a local chain and a Docker stand-in.
import { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer as createNetServer } from "node:net";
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
import {
  createWalletClient,
  encodeFunctionData,
  http,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { privateDirectories } from "./private-directories.ts";
import { deriveDockerBinaryTransition } from "../../deploy/linux/web2-docker-transition.ts";
import { applyWeb2LiveToGraph, type Web2LivePolicySelection } from "../../deploy/linux/web2-live-release.ts";
import {
  acquireOperation,
  hash,
  processIdentity,
} from "../../deploy/linux/backend-state.ts";
import { type NativeGraph } from "../../deploy/linux/full-native-config.ts";
import {
  canonicalDigest,
  evidenceId,
  readPrivateJSON,
  signRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../../deploy/linux/installed-records.ts";
import type {
  FullRelease,
  Web2BootstrapRelease,
} from "../../deploy/linux/installed-release.ts";
import {
  type InstalledContainer,
  type InstalledTarget,
} from "../../deploy/linux/local-target-controller.ts";
import {
  startManagedKeyAgent,
  type Web2SigningAdmission,
} from "../../deploy/linux/managed-key-channel.ts";
import { type PublicIngress } from "../../deploy/linux/public-ingress.ts";
import { sharedLeaf } from "./shared-ingress.ts";
import { type Web2SchemaPlan } from "../../deploy/linux/web2-initialization.ts";
import type { Web2LaunchConfiguration } from "../../deploy/linux/web2-launch.ts";
import {
  authenticateWeb2Enrollment,
  type Web2ChainAuthority,
  type Web2HostAdmission,
  type Web2InstallPlan,
} from "../../deploy/linux/web2-profile-authority.ts";
import {
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../../deploy/linux/web2-runtime-binding.ts";
import {
  type Web2UpgradeJournal,
} from "../../deploy/linux/web2-state-preserving-upgrade.ts";
import type { Web2UpgradeOperationConfiguration } from "../../deploy/linux/web2-upgrade-cli.ts";
import { canonical, hashJson, hashText } from "../../packages/community/common.ts";
import {
  enrollmentDocument,
  policyDocument,
} from "../../packages/community/hosted-enrollment.ts";
import { preparePin } from "../../packages/community/ipfs.ts";
import { createLyrics } from "../../packages/community/lyric-manifest.ts";
import { ownerAuthorizationTypedData } from "../../packages/community/owner-authorization-typed-data.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../../packages/community/owner-policy.ts";
import { postsAbi } from "../../packages/community/post-chain.ts";
import {
  ABSENT_REGISTRATION,
  validatePost,
} from "../../packages/community/post-manifest.ts";
import {
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../../packages/community/web2-directory.ts";
import {
  installationPlanCommitmentTypedData,
  unsignedInstallationPlanCommitment,
  type Web2InstallationPlanCommitment,
} from "../../packages/community/web2-installation-commitment.ts";
import {
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
} from "../../packages/community/web2-native-business-binding.ts";
import { web2PublishingActivationBodyFor } from "../../packages/community/web2-publishing-activation.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../../packages/community-setup/linux-web2-profile.ts";
import {
  ownerGrantDigest,
  validateOwnerGrant,
} from "../../packages/release/owner-grant.ts";
import type { RecognitionProfile } from "../../packages/recognition/intent.ts";
import { communityIpfsTransport } from "../../services/community-deployment-profile.ts";
import { Miniflare } from "miniflare";
import { communityMigrations } from "../../harness/package-migrations.ts";
import {
  allocateDistinctLoopbackPorts,
  leaseDistinctLoopbackPortTriplet,
} from "./distinct-loopback-ports.ts";
import { hostedFixture } from "./hosted-community-enrollment.ts";

export const execFileAsync = promisify(execFile);

export const QUALIFIED_MIRROR_CID =
  "bafybeihedtk2wlpexcezdcovuycdlachulx2wujedtwmchi3jinirp4wme";
export const GEN1_SOURCE_HEAD = "b427d02b4971551ca26bdee7b763e1c35834084e";
export const GEN2_SOURCE_HEAD = "95645cc478663d13a7cbda64ad3851746e5ab325";
export const DISPOSABLE_CONTAINER_SCRIPT = join(
  process.cwd(),
  "test/fixtures/disposable-web2-container.ts",
);
export const OPERATOR_CLI_SCRIPT = join(
  process.cwd(),
  "deploy/linux/web2-upgrade-cli.ts",
);

export const OVERLAY_PATHS = [
  "packages/community/catalog-phase-rebuild.sql",
  "packages/community/catalog-obligation.sql",
  "packages/community/native-business.sql",
];

export async function reserveDistinctLoopbackPorts(
  count: number,
  exclude: Iterable<number> = [],
): Promise<number[]> {
  return allocateDistinctLoopbackPorts(count, exclude);
}

export async function generateSelfSignedTls(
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

/** The first installed release's schema. Frozen here because CI's shallow
 * checkout cannot read it from that commit. */
export const FIRST_RELEASE_SCHEMA = join(
  process.cwd(),
  "test/fixtures/web2-schema-b427d02b",
);

export async function loadMigrationAndSchemaPlan(
  releaseSha256: string,
  options: {
    privateDance?: boolean;
    frozenSchema?: string;
    /** A release that grades Study by v5 carries 0028; earlier ones do not. */
    studyGraderV5?: boolean;
    liveAfterStudy?: boolean;
    livePaid?: boolean;
    pre0033?: boolean;
    /** The prize drawing with its own wallet, and comments under a song. */
    drawingAndComments?: boolean;
  } = {},
) {
  const migrationDir = join(
    process.cwd(),
    "apps/community-wizard/infra/migrations",
  );
  const allFiles = options.frozenSchema
    ? (JSON.parse(
        await readFile(join(options.frozenSchema, "migrations.json"), "utf8"),
      ) as string[])
    : (await readdir(migrationDir))
        // The closed copy starts with a fresh install. Both paid Live upgrade generations predate 0033.
        .filter((name) =>
          (name.endsWith(".sql") && name < "0033") ||
          ((options.drawingAndComments === true || (options.livePaid === true && !options.pre0033)) && /^003[34]_song_/.test(name))
        )
        .sort();
  const files = communityMigrations(allFiles, {
    rewards: true,
    ownerPublishing: true,
    v4: true,
    rewardClosure: true,
    media: true,
    dance: true,
    ...(options.privateDance ? { privateDance: true } : {}),
    ...(options.studyGraderV5 ? { studyGraderV5: true } : {}),
    ...(options.liveAfterStudy ? { liveSwarm: true } : {}),
    ...(options.livePaid ? { livePaid: true } : {}),
    ...(options.drawingAndComments ? { quicknet: true, drawingSender: true } : {}),
  });
  if (options.liveAfterStudy && !options.livePaid) {
    assert.deepEqual(files.slice(-2), ["0028_study_grader_v5.sql", "0029_live.sql"]);
  }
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
  if (options.frozenSchema) {
    const separators = [
      "-- catalog-phase-statement\n",
      "-- catalog-obligation-statement\n",
      "-- native-transition-statement\n",
    ] as const;
    overlays = await Promise.all(
      OVERLAY_PATHS.map(async (name, idx) => {
        const sql = await readFile(join(options.frozenSchema!, name), "utf8");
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

function migrationFiles(plan: { migrations: ReadonlyArray<{ name: string; sql: string }> }) {
  return Object.fromEntries(plan.migrations.map(({ name, sql }) => ["sql/" + name, sql]));
}

export async function hasAmbientCheckoutOrModules(dir: string) {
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

export async function releaseSafeTempRoot() {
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

export async function restoreWritable(dir: string) {
  try {
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) await restoreWritable(target);
      // chmod follows links, and a link may lead out of the fixture.
      else if (!entry.isSymbolicLink())
        await chmod(target, 0o600).catch(() => {});
    }
  } catch {
    /* Ignore best-effort cleanup errors. */
  }
}

export async function createImmutableReleaseTree(
  releaseRoot: string,
  sourceHead: string,
  sourceTree: string,
  imageId: string,
  migrationPlan: Record<string, unknown>,
  marker: string,
  trust: TrustAnchor,
  privateKey: Uint8Array,
  overrideBootstrapModuleBytes?: Uint8Array,
  extraFiles: Record<string, string> = {},
): Promise<SignedRecord<Web2BootstrapRelease>> {
  const files = new Map<string, Uint8Array>();
  const put = (path: string, content: string) =>
    files.set(path, new TextEncoder().encode(content));
  for (const [path, content] of Object.entries(extraFiles)) put(path, content);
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
        new URL("../../deploy/linux/web2-production-bootstrap.ts", import.meta.url),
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

export interface StubContainerRecord {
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
    NetworkMode?: string;
    PortBindings?: Record<string, Array<{ HostIp: string; HostPort: string }>>;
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

export interface UpgradeDockerState {
  daemonId: string;
  networkId: string;
  containerScript: string;
  logFile: string;
  availableImages: string[];
  containers: StubContainerRecord[];
  counts: { create: number; start: number; stop: number; rm: number };
  injectLostReply?: "stop" | "rm" | "create" | "start" | null;
  injectRefusalNoEffect?: "stop" | "rm" | "create" | "start" | null;
  /** Docker is cut inside its next removal and calls the container dead. */
  injectCutRemoval?: boolean;
  injectConfigDriftImage?: string | null;
  injectStartFailure?: boolean;
  /** What Docker reports for a container that had to be killed, until reset. */
  injectStopExitCode?: number;
  injectRaceStartAfterNextInspect?: string | null;
  /** Docker does not answer, as while it restarts. */
  injectDaemonDown?: boolean;
  /** Containers that a stop command stopped since their last start. */
  stopEvents?: Record<string, number>;
}

/** Disposable Docker CLI stub that actually spawns and terminates out-of-process
 * disposable-web2-container.ts OS processes on start/stop, reports real process
 * liveness on inspect, and supports exact failure/lost-reply injection. */
export async function createUpgradeDockerStub(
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
// Two commands can run side by side, so neither may read half a file.
const write = (s) => {
  const next = statePath + "." + process.pid;
  fs.writeFileSync(next, JSON.stringify(s, null, 2) + "\\n", { mode: 0o600 });
  fs.renameSync(next, statePath);
};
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
if (state.injectDaemonDown) {
  process.stderr.write("Cannot connect to the Docker daemon\\n");
  process.exit(1);
}
refreshLiveness(state);
if (args[0] === "events") {
  const id = args.find((a) => a.startsWith("container="))?.slice("container=".length);
  const time = (name) => {
    const value = args[args.indexOf(name) + 1];
    return /^[0-9.]+$/.test(value) ? Number(value) * 1000 : Date.parse(value);
  };
  // The real command waits for an end that has not come yet.
  if (!args.includes("event=stop") || !(time("--until") <= Date.now())) process.exit(1);
  const stopped = state.stopEvents?.[id];
  if (stopped >= time("--since") && stopped <= time("--until")) process.stdout.write('"stop"\\n');
  process.exit(0);
}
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
  const ports = {};
  for (const [i, a] of args.entries()) if (a === "--publish") {
    const [ip, host, inside] = args[i + 1].split(":");
    (ports[inside + "/tcp"] ??= []).push({ HostIp: ip, HostPort: host });
  }
  let i = 2;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "--pull=never" || a === "--read-only" || a === "--cap-drop=ALL" || a === "--security-opt=no-new-privileges" || a === "--restart=no" || a.startsWith("--log-driver=") || a.startsWith("--log-opt=")) continue;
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
    HostConfig: { Privileged: false, ReadonlyRootfs: true, PidMode: "", RestartPolicy: { Name: "no" }, CapDrop: ["ALL"], NetworkMode: args[args.indexOf("--network") + 1], PortBindings: ports },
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
  if (row.State.Running) (state.stopEvents ??= {})[id] = Date.now();
  row.State.Status = "exited";
  row.State.Running = false;
  row.State.Pid = 0;
  row.State.ExitCode = state.injectStopExitCode || 0;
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
  if (!isPreflightProbe && state.injectCutRemoval) {
    state.injectCutRemoval = false;
    Object.assign(state.containers[idx].State, { Status: "dead", Dead: true });
    write(state);
    process.stderr.write("simulated cut removal\\n");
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
  if (row.State.Dead) {
    process.stderr.write("container is marked for removal and cannot be started\\n");
    process.exit(1);
  }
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
  if (state.stopEvents) delete state.stopEvents[id];
  row.State.Status = "running";
  row.State.Running = true;
  row.State.Pid = child.pid;
  row.State.ExitCode = 0;
  row.State.StartedAt = new Date().toISOString();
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

export function makeContainerSpec(
  installationId: string,
  releaseRoot: string,
  imageId: string,
  planDir: string,
  networkId: string,
  stateRoots: Record<string, string>,
  runtimeDir: string,
  containerName: string,
  upstreamPort: number,
  /** The folder of the service's sockets, as a real server mounts it. */
  inputs?: string,
): InstalledContainer {
  const user = inputs ? process.getuid!() + ":" + process.getgid!() : "1000:1000";
  const argv = [
    join(releaseRoot, "toolchain/node"),
    join(releaseRoot, "full-launch.mjs"),
    join(planDir, "web2-launch.json"),
  ];
  const config = {
    Image: imageId,
    Entrypoint: [argv[0]!],
    Cmd: argv.slice(1),
    User: user,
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
    user,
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
      ...(inputs ? [{ source: inputs, target: inputs, readOnly: true }] : []),
    ],
  };
}

export async function httpsCall(input: {
  port: number;
  ca: Buffer;
  serverName: string;
  host: string;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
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

async function extractLogErrorId(logFile?: string): Promise<string | undefined> {
  if (!logFile) return undefined;
  const text = await readFile(logFile, "utf8").catch(() => "");
  if (!text.trim()) return undefined;
  return extractNonSecretErrorId(text);
}

export async function waitForUpstreamReady(
  port: number,
  ca: Buffer,
  serverName: string,
  host: string,
  timeoutMs = 20_000,
  options: { checkAlive?: () => Promise<void>; logFile?: string } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (options.checkAlive) await options.checkAlive();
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
  const errorId = await extractLogErrorId(options.logFile);
  const suffix = errorId ? ` (after ${timeoutMs}ms; logErrorId=${errorId})` : "";
  if (lastError instanceof Error) {
    if (suffix) lastError.message = `${lastError.message}${suffix}`;
    throw lastError;
  }
  throw new Error(`upstream_never_ready${suffix}`);
}

export function extractCookieHeader(
  headers: Record<string, string | string[] | undefined>,
): string {
  const raw = headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  assert(list.length > 0, "expected_set_cookie_header");
  return list.map((item) => item.split(";")[0]!).join("; ");
}

export async function runOperatorCli(
  configPath: string,
  action:
    | "upgrade"
    | "rollback"
    | "status"
    | "restore-backup"
    | "abort-restore-pre-swap"
    | "release-control",
  extraArgs: string[] = [],
): Promise<{
  exitCode: number;
  signal?: string;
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
        // Longer than the product's 120 s readback window, so its own error is reported.
        timeout: 180_000,
        env: process.env,
      },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as {
      code?: number;
      signal?: string;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      ...(err.signal ? { signal: err.signal } : {}),
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? "",
    };
  }
}

export const SUPPORTED_NODE_ERRNOS: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "EPERM",
  "ESRCH",
  "EEXIST",
  "EADDRINUSE",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "EPIPE",
]);

export const KNOWN_SAFE_CLI_ERROR_IDS: ReadonlySet<string> = new Set([
  "web2_upgrade_container_stopped",
  "web2_upgrade_initialize_receipt_missing",
  "web2_upgrade_initialize_receipt_mismatch",
  "community_dance_renderer_ownership_uncertain",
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
  "web2_docker_binary_changed_without_transition",
  "web2_docker_binary_transition_invalid",
  "web2_upgrade_docker_binary_not_rotated",
  "web2_upgrade_rollback_prior_docker_binary_required",
  "web2_restore_prior_docker_binary_required",
  "web2_restore_abort_successor_docker_binary_required",
  "web2_upgrade_journal_missing",
  "deployment_in_maintenance_reconcile_original_operation",
  "web2_upgrade_dance_policy_changed",
  "web2_upgrade_dance_renderer_required",
  "web2_upgrade_dance_renderer_socket_changed",
  "web2_upgrade_karaoke_operator_changed",
  "web2_upgrade_operator_signer_mismatch",
  "web2_upgrade_pirate_names_changed",
  "web2_upgrade_private_practice_template_unsupported",
  "web2_upgrade_state_root_changed",
  "web2_upgrade_study_profile_changed",
  "web2_upgrade_policy_expired",
  "web2_upgrade_policy_invalid",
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
  "container_identity_or_config_conflict",
  "original_resource_binding_changed",
  "successor_daemon_config_digest_mismatch",
  "invalid_community_mirrors",
  "key_channel_timeout",
  "key_channel_incomplete",
  "key_agent_changed",
  "key_agent_authentication_failed",
  "key_ref_denied",
  "web2_record_signing_denied",
]);

/** Extract only a known-safe nonsecret error identifier or supported Node errno
 * from the actual exception header or structured `code:` property in CLI stderr.
 * Ignores source snippets, file paths, stack frames, and unrecognized tokens. */
export function extractNonSecretErrorId(stderr: string): string {
  const lines = stderr.split(/\r?\n/);
  let failureClass: string | undefined;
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
    const kind = /^(HttpRequestError|SyntaxError|SocketError): /.exec(rawLine);
    if (kind) failureClass ??= kind[1];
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
  return headerSafeId ?? structuredSafeId ?? failureClass ?? "unknown_cli_error";
}

/** Assert a fault-injected CLI run failed for the intended Docker command error,
 * consumed its injected fault flag, and persisted the expected journal phase (or
 * deliberate absence) before any downstream assertions that could mask an earlier
 * refusal. */
export async function assertInjectedDockerFailureReached(input: {
  label: string;
  result: { exitCode: number; signal?: string; stdout: string; stderr: string };
  docker: { readState: () => Promise<UpgradeDockerState> };
  injectedField: "injectLostReply" | "injectRefusalNoEffect" | "injectStartFailure";
  journalPath: string;
  expectedJournalPhase: Web2UpgradeJournal["phase"] | null;
}): Promise<Web2UpgradeJournal | undefined> {
  const errorId = extractNonSecretErrorId(input.result.stderr);
  const postState = await input.docker.readState();
  if (input.result.exitCode === 0 || errorId !== "backend_command_failed_or_custody_uncertain") {
    const signal = input.result.signal;
    const stoppedBy = !signal ? "none" :
      ["SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV"].includes(signal) ? signal : "other";
    const phases = new Set(["starting_predecessor", "prepared", "staged", "stopping", "stopped", "backing_up",
      "backed_up", "rolling_back", "retiring_prior", "retired_prior", "committed",
      "creating", "created", "starting", "completed"]);
    const phase = await readPrivateJSON<Web2UpgradeJournal>(input.journalPath).then(
      (j) => phases.has(j.phase) ? j.phase : "unknown",
      () => "unavailable",
    );
    const consumed = postState[input.injectedField] ===
      (input.injectedField === "injectStartFailure" ? false : null);
    assert.fail(input.label + " expected injected Docker failure " + JSON.stringify({
      errorId, exitCode: input.result.exitCode, signal: stoppedBy,
      stderrBytes: Buffer.byteLength(input.result.stderr), phase, consumed,
    }));
  }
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
export async function assertCliRefusal(input: {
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

/** A private host with a registered community on a local chain, its TLS ingress
 * stand-in and the key files an installation needs, before any release runs. */
export async function createDisposableCommunityHost(
  options: {
    rootPrefix?: string;
    /** An existing private directory under `/run`. The real service entry
     * refuses any other native runtime directory. The caller removes it. */
    runtimeDirectory?: string;
    lowFeeQuote?: boolean;
    recognitionProfile?: RecognitionProfile;
    /** The main address is a Handshake name. */
    primary?: boolean;
  } = {},
) {
  const rootPrefix = options.rootPrefix ?? "pirate-web2-upgrade-";
  const baseTmp = await releaseSafeTempRoot();
  const root = await mkdtemp(join(baseTmp, rootPrefix));
  await chmod(root, 0o700);

  let leasedPorts:
    | Awaited<ReturnType<typeof leaseDistinctLoopbackPortTriplet>>
    | undefined;
  let hosted: Awaited<ReturnType<typeof hostedFixture>> | undefined;
  try {
  leasedPorts = await leaseDistinctLoopbackPortTriplet();
  const [upstreamPort, ingressHttpPort, ingressHttpsPort] = leasedPorts.ports;
  const releasePorts = leasedPorts.release;
  hosted = await hostedFixture(
    { challengeSeconds: 20 },
    {
      chainId: 6343,
      ...(options.lowFeeQuote ? { lowFeeQuote: true } : {}),
    },
  );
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
  const origin = options.primary ? "https://upgrade-disposable.hns-test" : "https://upgrade-disposable.example";
  const originHost = new URL(origin).host;
  const upstreamServerName = options.primary ? originHost : "pirate-app.internal";

  const dirs = {
    control: join(root, "control"),
    keyLease: join(root, "key-lease"),
    keyAgent: join(root, "key-agent"),
    web2Signing: join(root, "web2-signing"),
    secrets: join(root, options.primary ? "inputs" : "secrets"),
    plan: join(root, "plan"),
    admission: join(root, "admission"),
    state: join(root, "state"),
    database: join(root, "state/database"),
    objects: join(root, "state/objects"),
    jobs: join(root, "state/jobs"),
    scheduler: join(root, "state/scheduler"),
    readiness: join(root, "state/readiness"),
    runtime: options.runtimeDirectory ?? join(root, "runtime"),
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
  const ingressCertDir = join(dirs.secrets, "ingress-tls");
  await mkdir(ingressCertDir, { recursive: true, mode: 0o700 });
  const ingressTls = await generateSelfSignedTls(ingressCertDir, originHost);
  const ingressCa = await readFile(ingressTls.certificateFile);
  const ingressPkiDir = join(dirs.ingressData, "pki", "authorities", "local");
  await mkdir(ingressPkiDir, { recursive: true, mode: 0o700 });
  await writeFile(join(ingressPkiDir, "root.crt"), ingressCa, { mode: 0o600 });
  const readbackKeyFile = join(dirs.secrets, "readback.key");
  await writeFile(readbackKeyFile, options.primary ? randomBytes(32).toString("hex") : randomBytes(32), { mode: 0o600 });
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
  const recognitionProfile: RecognitionProfile = options.recognitionProfile ?? {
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
  const redeemedStatus = redeemed.body as {
    operations: Array<{ kind: string; transactionHash?: Hex }>;
  };
  const registrationTxHash = redeemedStatus.operations.find(
    (op) => op.kind === "registration",
  )?.transactionHash;
  assert(registrationTxHash, JSON.stringify(redeemed.body));
  await hosted.mine([registrationTxHash]);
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

  return {
    root,
    hosted,
    signingKey,
    trust,
    installationId,
    durableScope,
    origin,
    originHost,
    upstreamPort,
    releasePorts,
    upstreamServerName,
    dirs,
    tls,
    upstreamCa,
    ingressHttpPort,
    ingressHttpsPort,
    ingressTls,
    ingressCa,
    readbackKeyFile,
    publisherKeyFile,
    caddyStubPath,
    signingKeyFile,
    keyAuthBytes,
    keyAuthenticationFile,
    recognitionProfile,
    publisherWallet,
    input,
    prepared,
    deployment,
    draft,
    chain,
  };
  } catch (error) {
    await hosted?.close().catch(() => {});
    await leasedPorts?.release().catch(() => {});
    await rm(root, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
export type DisposableCommunityHost = Awaited<
  ReturnType<typeof createDisposableCommunityHost>
>;

type HostedCommunity = Awaited<ReturnType<typeof hostedFixture>>;
type CommunityConfiguration = Awaited<
  ReturnType<HostedCommunity["permissionless"]>
>["config"];

/** A genuine song post: pinned audio, lyrics and manifest, not yet on chain. */
export async function prepareDisposableSong(
  hosted: HostedCommunity,
  config: CommunityConfiguration,
  options: {
    authorId: Hex;
    audioBytes: Uint8Array;
    configurationRevision?: number;
    allowsDerivatives?: boolean;
    lyrics?: string;
    postId?: Hex;
  },
) {
  const { audioBytes, authorId } = options;
  const audioPin = await preparePin(audioBytes, "audio/mpeg");
  hosted.pins.set(audioPin.uri, audioBytes);

  const postId =
    options.postId ?? (hashText("upgrade-fixture-original-post-4") as Hex);
  const lyrics = createLyrics(
    {
      chainId: 6343,
      postsContract: config.postsContract,
      communityId: config.communityId,
      postId,
    },
    options.lyrics ??
      "First line of the preserved song\nSecond line survives upgrade",
    "en",
  );
  const lyricsBytes = new TextEncoder().encode(canonical(lyrics));
  const lyricsPin = await preparePin(lyricsBytes, "application/json");
  hosted.pins.set(lyricsPin.uri, lyricsBytes);

  const own = options.postId ?? "";
  const reservationId = hashText(`upgrade-fixture-reservation${own}`) as Hex;
  const recordingId = hashText(`upgrade-fixture-recording${own}`) as Hex;
  const intentJson = canonical({
    communityId: config.communityId,
    postId,
    reservationId,
    recordingId,
  });
  const intentSha256 = hashText(intentJson) as Hex;

  const manifest = validatePost({
    schema: "pirate.community-post/4" as const,
    chainId: 6343 as const,
    postsContract: config.postsContract,
    communityId: config.communityId,
    postId,
    authorId,
    kind: "song" as const,
    revision: 1,
    configurationRevision:
      options.configurationRevision ?? config.configurationRevision,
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
    terms: {
      revision: 1,
      allowsDerivatives: options.allowsDerivatives ?? false,
    },
    recognition: {
      namespace: config.policies.recognition!.namespace,
      profileSha256: config.policies.recognition!.sha256,
      intentSha256,
      reservationId,
      recordingId,
    },
  });
  const manifestBytes = new TextEncoder().encode(canonical(manifest));
  const manifestPin = await preparePin(manifestBytes, "application/json");
  hosted.pins.set(manifestPin.uri, manifestBytes);
  return {
    postId,
    authorId,
    audioBytes,
    audioPin,
    lyrics,
    manifest,
    manifestPin,
    intentJson,
    intentSha256,
    reservationId,
  };
}
export type DisposableSong = Awaited<ReturnType<typeof prepareDisposableSong>>;

/** Send the song's manifest to the community's posts contract. */
export const sendDisposableSong = (
  publisherWallet: DisposableCommunityHost["publisherWallet"],
  song: DisposableSong,
) =>
  publisherWallet.sendTransaction({
    to: song.manifest.postsContract,
    data: encodeFunctionData({
      abi: postsAbi,
      functionName: "publishRevision",
      args: [
        song.manifest.communityId,
        song.postId,
        0n,
        BigInt(song.manifest.configurationRevision),
        song.authorId,
        0,
        song.manifestPin.sha256,
        song.manifestPin.uri,
      ],
    }),
  });

/** Publish the song's manifest on the community's posts contract. */
export async function publishDisposableSong(
  hosted: HostedCommunity,
  publisherWallet: DisposableCommunityHost["publisherWallet"],
  song: DisposableSong,
) {
  const hash = await sendDisposableSong(publisherWallet, song);
  await hosted.mine([hash]);
  const receipt = await hosted.client.getTransactionReceipt({ hash });
  assert.equal(receipt.status, "success");
  return hash;
}

/** Record the published song's own submission, job, obligation and audio. */
export async function seedDisposableSong(input: {
  db: D1Database;
  media: R2Bucket;
  song: DisposableSong;
  accountId: string;
  ownerWallet: Address;
  transactionHash: Hex;
  now: number;
  /** For a further song: its own rows beside those of the first one. */
  further?: boolean;
}) {
  const { db, media, song, now } = input;
  const submissionId = input.further ? randomUUID() : "11111111-1111-4111-8111-111111111111";
  const jobId = input.further ? randomUUID() : "22222222-2222-4222-8222-222222222222";
  const own = input.further ? song.postId : "1";
  const saved = await media.put(`submissions/${submissionId}/audio.mp3`, song.audioBytes, {
    httpMetadata: { contentType: "audio/mpeg" },
    customMetadata: { sha256: song.audioPin.sha256 },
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
        input.accountId,
        song.authorId,
        song.postId,
        `idem-upgrade-fixture-${own}`,
        hashText(`req-upgrade-fixture-${own}`),
        JSON.stringify({
          title: song.manifest.title,
          language: song.manifest.language,
          rating: song.manifest.rating,
          lyricsText: song.lyrics.sourceText,
        }),
        input.ownerWallet,
        JSON.stringify({ mode: "owner_curated" }),
        song.audioPin.sha256,
        song.audioBytes.byteLength,
        `submissions/${submissionId}/audio.mp3`,
        "sealed",
        saved!.etag,
        now,
        now,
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
        hashText(`job-input-upgrade-fixture-${own}`),
        JSON.stringify({
          communityId: song.manifest.communityId,
          policy: { version: CATALOG_OWNER_POLICY_VERSION },
        }),
        "publication",
        JSON.stringify({ transactionHash: input.transactionHash }),
        1,
        now,
        now,
        now,
      ),
    db
      .prepare(
        `INSERT INTO publication_catalog_obligations(
          job_id,intent_json,intent_sha256,reservation_id,state,posting_json,chain_receipt_json,promotion_receipt_json
        ) VALUES(?,?,?,?,?,?,?,?)`,
      )
      .bind(
        jobId,
        song.intentJson,
        song.intentSha256,
        song.reservationId,
        "complete",
        JSON.stringify({
          postId: song.postId,
          transactionHash: input.transactionHash,
        }),
        JSON.stringify({
          transactionHash: input.transactionHash,
          status: "success",
        }),
        JSON.stringify({ promoted: true, reservationId: song.reservationId }),
      ),
    db
      .prepare(
        "UPDATE publication_jobs SET phase='published', updated_at=? WHERE job_id=?",
      )
      .bind(now, jobId),
  ]);
  return { submissionId, jobId };
}

export async function createDisposableInstallationFixture(
  t: TestContext,
  options: {
    /** The main address is a Handshake name, with its own entrance and publisher custody. */
    primary?: boolean;
    seedPost?: boolean;
    appendPrivateDance?: boolean;
    studyBaseline?: boolean;
    /** Both generations carry the same paid Live selection and ledger. */
    paidLive?: boolean;
    /** Media objects stored with the seeded post, before generation one restarts. */
    seedObjects?: Record<string, string>;
    retainedEns?: boolean | "return" | "replace";
    gen2ExtraFiles?: Record<string, string>;
    fixtureTransport?: NativeGraph["fixtureTransport"];
    lowFeeQuote?: boolean;
    recognitionProfile?: RecognitionProfile;
    /** Both generations carry this redirect. Its folder is outside the installation. */
    hnsRedirect?: PublicIngress["hnsRedirect"];
    /** Generation two is signed for a Docker client with this digest. */
    rotatedDocker?: (installed: Buffer) => string;
  } = {},
) {
  const seedPost = options.seedPost ?? true;
  const appendPrivateDance = options.appendPrivateDance ?? false;
  const {
    root,
    hosted,
    signingKey,
    trust,
    installationId,
    durableScope,
    origin,
    originHost,
    upstreamPort,
    releasePorts,
    upstreamServerName,
    dirs,
    tls,
    upstreamCa,
    ingressHttpPort,
    ingressHttpsPort,
    ingressTls,
    ingressCa,
    readbackKeyFile,
    publisherKeyFile,
    caddyStubPath,
    signingKeyFile,
    keyAuthBytes,
    keyAuthenticationFile,
    recognitionProfile,
    publisherWallet,
    input,
    deployment,
    draft,
    chain,
    prepared,
  } = await createDisposableCommunityHost({
    ...(options.lowFeeQuote ? { lowFeeQuote: true } : {}),
    ...(options.recognitionProfile
      ? { recognitionProfile: options.recognitionProfile }
      : {}),
    ...(options.primary ? { primary: true } : {}),
  });
  // Registered before the rest of the setup. Were that to fail, whatever it had
  // left open would keep the test process from ever exiting. Port leases stay
  // held across all stop/rebind cycles and are released in finally after children exit.
  const cleanups: Array<() => Promise<unknown>> = [];
  t.after(async () => {
    try {
      for (const cleanup of cleanups) await cleanup();
      await hosted.close();
      await restoreWritable(dirs.gen1Release);
      await restoreWritable(dirs.gen2Release);
      await rm(root, { recursive: true, force: true });
    } finally {
      await releasePorts().catch(() => {});
    }
  });

  // The first Live opt-in on hop two needs an installed Study ledger on hop one.
  const baseline = options.paidLive
    ? { privateDance: true, studyGraderV5: true, liveAfterStudy: true, livePaid: true, pre0033: true }
    : options.studyBaseline ? { privateDance: true, studyGraderV5: true } : {};
  const paidLive = options.paidLive ? {
    schema: "pirate.web2-live-policy/1", enabled: true,
    hostWallet: "0x" + "12".repeat(20), paidOwner: "0x" + "34".repeat(20),
    swarmNodeUrl: "https://writer.example.invalid", swarmGatewayUrl: "https://gateway.example.invalid",
    gnosisRpcUrls: ["https://left.example.invalid", "https://right.example.invalid"],
    feedKeyFile: join(dirs.secrets, "live-feed.key"),
  } as const satisfies Web2LivePolicySelection : undefined;
  if (paidLive) await writeFile(paidLive.feedKeyFile, "11".repeat(32) + "\n", { mode: 0o600, flag: "wx" });
  const gen1ReleaseSha256 = hash("release-tree:" + GEN1_SOURCE_HEAD);
  const gen2ReleaseSha256 = hash("release-tree:" + GEN2_SOURCE_HEAD);
  const gen1MigrationPlan = await loadMigrationAndSchemaPlan(
    gen1ReleaseSha256,
    appendPrivateDance ? { frozenSchema: FIRST_RELEASE_SCHEMA } : baseline,
  );
  const gen2MigrationPlan = await loadMigrationAndSchemaPlan(
    gen2ReleaseSha256,
    appendPrivateDance ? { privateDance: true } : baseline,
  );
  const gen1ImageId = "sha256:" + hash("image:gen1");
  const gen2ImageId = "sha256:" + hash("image:gen2");

  const pages = options.retainedEns === "replace" ? await (async () => {
    const { builtPages } = await import("./ens-page-change.ts");
    const pair = await builtPages(t, { trust, privateKey: signingKey }, installationId, origin, draft.enrollment.communityId);
    const a = await pair.build(GEN1_SOURCE_HEAD), b = await pair.build(GEN2_SOURCE_HEAD);
    return { ...pair, a, b, ...pair.session(a.rootCid) };
  })() : undefined;
  const gen1Bootstrap = await createImmutableReleaseTree(
    dirs.gen1Release,
    GEN1_SOURCE_HEAD,
    "1".repeat(40),
    gen1ImageId,
    gen1MigrationPlan,
    "gen1",
    trust,
    signingKey,
    undefined,
    paidLive ? migrationFiles(gen1MigrationPlan) : undefined,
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
    undefined,
    { ...options.gen2ExtraFiles, ...(pages && Object.fromEntries([...pages.b.entries]
      .map(([path, entry]) => [path, entry.content.toString()]))), ...(paidLive ? migrationFiles(gen2MigrationPlan) : {}) },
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
    options.primary ? dirs.secrets : undefined,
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
    options.primary ? dirs.secrets : undefined,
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
  cleanups.push(() => docker.stopAllProcesses());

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
  cleanups.push(
    () => new Promise<void>((resolve) => dummySocketServer.close(() => resolve())),
  );
  dummySocketServer.listen(dockerSocket);
  await once(dummySocketServer, "listening");
  await chmod(dockerSocket, 0o600);

  // The entrance keeps its key in a folder that no part of the site is in.
  const entranceRoot = options.primary ? await mkdtemp(join(dirname(root), "pirate-web2-entrance-")) : undefined;
  if (entranceRoot) cleanups.push(() => rm(entranceRoot, { recursive: true, force: true }));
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
    // A redirect needs the port of the origin. An upgrade never opens it.
    httpsPort: options.hnsRedirect ? 443 : ingressHttpsPort,
    tls: { kind: "local-fixture-ca" },
    ...(options.hnsRedirect ? { hnsRedirect: options.hnsRedirect } : {}),
    ...(entranceRoot ? {
      configurationFile: join(root, "Caddyfile"), httpPort: 80, httpsPort: 443,
      tls: { kind: "hns-primary", entrance: await sharedLeaf(entranceRoot, "DNS:" + originHost, originHost),
        placement: { ipv4: "192.0.2.1", ipv6: null, hostFingerprint } },
    } : {}),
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
    allowedReadOnlyRoots: options.primary ? [dirs.plan, dirs.secrets] : [dirs.plan],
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
    maintenanceConfiguration: paidLive ? {
      version: 1, scope: durableScope, name: "maintenance",
      intervalSeconds: 60, retryDelaySeconds: 15, leaseMs: 120_000,
    } : { scope: durableScope },
    allowedOrigins: [
      origin,
      hosted.proxyUrl,
      ...(paidLive ? [paidLive.swarmNodeUrl, ...paidLive.gnosisRpcUrls] : []),
      ...(options.fixtureTransport
        ? options.fixtureTransport.routes.map((route) => route.origin)
        : []),
    ],
    ...(options.fixtureTransport
      ? { fixtureTransport: structuredClone(options.fixtureTransport) }
      : {}),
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
  const gen2Target: InstalledTarget = {
    ...makeTarget(gen2ContainerSpec),
    ...(paidLive ? { livePolicyDigest: canonicalDigest(paidLive) } : {}),
  };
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
      keyReference: options.retainedEns === "return" ? "publisher" : "publisher-signing-key",
      generation: 1,
      publisher: input.config.publisher,
    },
    target: gen1Target,
    ingress,
    graph: makeBaseGraph(dirs.gen1Release, []),
    ...(paidLive ? { live: paidLive } : {}),
  };
  if (options.rotatedDocker) {
    const dockerSha256 = options.rotatedDocker(await readFile(docker.docker));
    Object.assign(gen2Target, { dockerSha256, dockerBinaryTransition:
      deriveDockerBinaryTransition(priorPolicyBody, gen2Bootstrap.body.artifactDigest, dockerSha256) });
  }
  if (options.retainedEns === "return") priorPolicyBody.preassignedCommunityKey = draft.enrollment.profile.communityKey;
  const ensMirrorAdmissionFile = pages ? pages.a.file : options.retainedEns
    ? await (await import("./web2-upgrade-ens.ts")).installEnsPage(root, priorPolicyBody, trust, signingKey,
        draft.enrollment.communityId, GEN1_SOURCE_HEAD, QUALIFIED_MIRROR_CID, options.retainedEns === "return")
    : undefined;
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
  if (pages) {
    const { a, b, act, wizard } = pages;
    priorPolicyBody.ensMirrorAdmissionSha256 = a.sha256;
    priorPolicyBody.graph.applicationBindings.push({ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([a.rootCid]) });
    assert.equal(await act(priorPolicyBody, a, "publish"), "published");
    const { reviewEnsPageChange } = await import("../../deploy/linux/web2-upgrade-names.ts");
    const { change, mirrors } = await reviewEnsPageChange({
      trust, prior: priorPolicyBody, admissionFile: a.file, wizardDirectory: wizard,
    }, { action: "replace", file: b.file, sha256: b.sha256 }, gen2Bootstrap.body, draft.enrollment.communityId);
    successorPolicyBody.target.ensPageChange = change;
    successorPolicyBody.ensMirrorAdmissionSha256 = b.sha256;
    successorPolicyBody.graph.applicationBindings.find(row => row.name === "COMMUNITY_MIRRORS_JSON")!.text = JSON.stringify(mirrors);
  }
  const priorPolicy = signRecord(priorPolicyBody, trust, signingKey);
  const successorPolicy = signRecord(successorPolicyBody, trust, signingKey);
  // The key agent signs Live bindings only against a retained signed policy.
  if (paidLive) await writeFile(
    join(dirs.secrets, "gen2-policy.json"), JSON.stringify(successorPolicy) + "\n", { mode: 0o600 },
  );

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
    custodyBindingDigest: (options.primary
      ? hashJson({ ...priorPolicyBody.publisherCustody, installationId })
      : hashText("upgrade-fixture-custody")) as `0x${string}`,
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

  const gen1Graph: NativeGraph = applyWeb2LiveToGraph({
    ...structuredClone(priorPolicyBody.graph),
    directoryRuntimeBinding: JSON.stringify(deployment),
    applicationBindings: [
      ...structuredClone(priorPolicyBody.graph.applicationBindings),
      { name: "COMMUNITY_NAME", text: draft.name },
      { name: "PLAN_ID", text: draft.deployment.planId },
      { name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: activationFile },
    ],
  }, paidLive).graph;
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

  const assertContainerAlive = async (containerId: string) => {
    const st = await docker.readState();
    const row = st.containers.find((c) => c.Id === containerId);
    if (!row || !row.State.Running || row.State.Pid <= 0) {
      const errorId = await extractLogErrorId(containerLogFile);
      throw new Error(
        `disposable_container_not_running:${row?.State.Status ?? "missing"}:exit=${row?.State.ExitCode ?? "unknown"}${errorId ? `:logErrorId=${errorId}` : ""}`,
      );
    }
    try {
      process.kill(row.State.Pid, 0);
    } catch {
      const errorId = await extractLogErrorId(containerLogFile);
      throw new Error(
        `disposable_container_exited_before_ready${errorId ? `:logErrorId=${errorId}` : ""}`,
      );
    }
  };

  // Start the REAL gen-1 container OS process via fake-docker-upgrade!
  // On boot it initializes persisted D1 via maintenance.bootstrap.mjs and opens TLS HTTPS.
  await execFileAsync(docker.docker, ["container", "start", gen1ContainerId]);
  await waitForUpstreamReady(
    upstreamPort,
    upstreamCa,
    upstreamServerName,
    originHost,
    60_000,
    {
      checkAlive: () => assertContainerAlive(gen1ContainerId),
      logFile: containerLogFile,
    },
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
  const song = await prepareDisposableSong(hosted, input.config, {
    authorId: gen1Session.authorId,
    audioBytes,
  });
  const { postId, audioPin } = song;

  if (seedPost) {
    const publishTxHash = await publishDisposableSong(
      hosted,
      publisherWallet,
      song,
    );

    // Stop gen-1 cleanly, re-hold upstreamPort while seeding D1 & R2 so no sibling
    // process can claim it during seedMf, then release right before restarting gen-1.
    await execFileAsync(docker.docker, [
      "container",
      "stop",
      "--time",
      "30",
      gen1ContainerId,
    ]);
    const seedHold = createNetServer();
    await new Promise<void>((resolve, reject) => {
      seedHold.once("error", reject);
      seedHold.listen(upstreamPort, "127.0.0.1", () => {
        seedHold.removeListener("error", reject);
        resolve();
      });
    });
    try {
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
        await seedDisposableSong({
          db,
          media,
          song,
          accountId: gen1Profile.accountId,
          ownerWallet,
          transactionHash: publishTxHash,
          now: hosted.state.clock,
        });
        const seedObjects = Object.entries(options.seedObjects ?? {});
        while (seedObjects.length > 0)
          await Promise.all(seedObjects.splice(-64).map(([key, body]) => media.put(key, body)));
      } finally {
        await seedMf.dispose();
      }
      for (const root of [dirs.database, dirs.objects]) await privateDirectories(root);
    } finally {
      if (seedHold.listening) {
        await new Promise<void>((resolve) => seedHold.close(() => resolve()));
      }
    }

    // Restart gen-1 and reset Docker counters to 0 so test assertions measure upgrade mutations cleanly!
    await execFileAsync(docker.docker, ["container", "start", gen1ContainerId]);
    await waitForUpstreamReady(
      upstreamPort,
      upstreamCa,
      upstreamServerName,
      originHost,
      60_000,
      {
        checkAlive: () => assertContainerAlive(gen1ContainerId),
        logFile: containerLogFile,
      },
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
        ...(paidLive ? { bindingPolicyFile: join(dirs.secrets, "gen2-policy.json") } : {}),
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
  cleanups.push(() => keyServer.close().catch(() => {}));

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
    prepared,
    docker,
    keyServer,
    ingress,
    gen1ContainerId,
    ensMirrorAdmissionFile, pages,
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
    assertContainerAlive,
    input,
    ownerGrant,
    grantScope: selBody.scope,
    speechKeyPath,
    recognitionProfile,
    paidLive,
  };
}
