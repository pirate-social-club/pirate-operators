import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  acquireOperation,
  hash,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import { canonicalDigest, evidenceId } from "../deploy/linux/installed-records.ts";
import {
  createLocalController,
  type InstalledContainer,
  type InstalledTarget,
} from "../deploy/linux/local-target-controller.ts";
import {
  buildDockerOciImageBindingFromBlobs,
  canonicalContainerConfigDigest,
  classifyDockerStoreMode,
  CONTAINERD_SNAPSHOTTER_DRIVER_TYPE,
  deriveDockerOciImageBindingFromTarBytes,
  deriveDockerOciImageBindingFromTarFile,
  deriveDockerOciImageBindingFromTarStream,
  DOCKER_OCI_IMAGE_BINDING_SCHEMA,
  DOCKER_STORE_CLASSIC,
  DOCKER_STORE_CONTAINERD,
  OCI_CONFIG_MEDIA_TYPE,
  OCI_INDEX_MEDIA_TYPE,
  OCI_LAYER_TAR_MEDIA_TYPE,
  OCI_MANIFEST_MEDIA_TYPE,
  parseStrictJson,
  readDockerOciImageBinding,
  runDockerImageIdentityCli,
  verifyDaemonImageForSpec,
  verifyDockerOciImageBinding,
  writeDockerOciImageBinding,
  type DockerOciImageBinding,
} from "../deploy/linux/docker-image-identity.ts";

interface BuiltOciFixture {
  tarPath: string;
  configDigest: string;
  manifestDigest: string;
  manifestSize: number;
  configSize: number;
  diffIds: string[];
  entrypoint: string[];
  cmd: string[];
  user: string;
  binding: DockerOciImageBinding;
}

async function buildOciHybridTarFixture(
  root: string,
  label: string,
  launch: { user: string; entrypoint: string[]; cmd: string[] },
  options?: {
    indexAnnotations?: Record<string, string>;
    manifestConfigDigestOverride?: string;
    reverseManifestLayers?: boolean;
    corruptLayerByte?: boolean;
  },
): Promise<BuiltOciFixture> {
  const work = join(root, `oci-build-${label}`);
  const blobs = join(work, "blobs", "sha256");
  await mkdir(blobs, { recursive: true, mode: 0o700 });
  const layerEntries: Array<{ mediaType: string; digest: string; size: number }> = [];
  const diffIds: string[] = [];
  const layerPaths: string[] = [];
  for (let i = 0; i < 3; i++) {
    const stage = join(root, `layer-src-${label}-${i}`);
    await mkdir(stage, { recursive: true, mode: 0o700 });
    await writeFile(join(stage, `part-${i}.txt`), `${label}-layer-${i}\n`, { mode: 0o600 });
    const rawTar = join(root, `layer-${label}-${i}.tar`);
    execFileSync("/usr/bin/tar", [
      "--format=gnu", "--sort=name", "--owner=0", "--group=0",
      "--numeric-owner", "--mtime=@0", "-cf", rawTar, "-C", stage, `part-${i}.txt`,
    ]);
    const layerBytes = await readFile(rawTar);
    const layerHex = hash(layerBytes);
    const layerDigest = "sha256:" + layerHex;
    const storedLayer = options?.corruptLayerByte && i === 0
      ? (() => { const copy = Buffer.from(layerBytes); copy[0] = (copy[0]! ^ 0xff) & 0xff; return copy; })()
      : layerBytes;
    await writeFile(join(blobs, layerHex), storedLayer, { mode: 0o600 });
    diffIds.push(layerDigest);
    layerPaths.push(`blobs/sha256/${layerHex}`);
    layerEntries.push({
      mediaType: OCI_LAYER_TAR_MEDIA_TYPE,
      digest: layerDigest,
      size: layerBytes.byteLength,
    });
  }
  const configObj = {
    architecture: "amd64",
    os: "linux",
    config: {
      User: launch.user,
      Entrypoint: launch.entrypoint,
      Cmd: launch.cmd,
      Env: ["NODE_PATH=", "NODE_OPTIONS="],
    },
    rootfs: { type: "layers", diff_ids: diffIds },
  };
  const configJson = JSON.stringify(configObj);
  const configBytes = Buffer.from(configJson, "utf8");
  const configHex = hash(configBytes);
  const configDigest = "sha256:" + configHex;
  await writeFile(join(blobs, configHex), configBytes, { mode: 0o600 });

  const manifestLayers = options?.reverseManifestLayers
    ? [...layerEntries].reverse()
    : layerEntries;
  const manifestObj = {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST_MEDIA_TYPE,
    config: {
      mediaType: OCI_CONFIG_MEDIA_TYPE,
      digest: options?.manifestConfigDigestOverride ?? configDigest,
      size: configBytes.byteLength,
    },
    layers: manifestLayers,
  };
  const manifestJson = JSON.stringify(manifestObj);
  const manifestBytes = Buffer.from(manifestJson, "utf8");
  const manifestHex = hash(manifestBytes);
  const manifestDigest = "sha256:" + manifestHex;
  await writeFile(join(blobs, manifestHex), manifestBytes, { mode: 0o600 });

  const indexDescriptor: Record<string, unknown> = {
    mediaType: OCI_MANIFEST_MEDIA_TYPE,
    digest: manifestDigest,
    size: manifestBytes.byteLength,
  };
  if (options?.indexAnnotations) indexDescriptor.annotations = options.indexAnnotations;
  const indexObj = {
    schemaVersion: 2,
    mediaType: OCI_INDEX_MEDIA_TYPE,
    manifests: [indexDescriptor],
  };
  await writeFile(join(work, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }), { mode: 0o600 });
  await writeFile(join(work, "index.json"), JSON.stringify(indexObj), { mode: 0o600 });
  await writeFile(
    join(work, "manifest.json"),
    JSON.stringify([{
      Config: `blobs/sha256/${configHex}`,
      RepoTags: null,
      Layers: layerPaths,
    }]),
    { mode: 0o600 },
  );
  const tarPath = join(root, `image-${label}.tar`);
  execFileSync("/usr/bin/tar", [
    "--format=gnu", "--sort=name", "--owner=0", "--group=0",
    "--numeric-owner", "--mtime=@0", "-cf", tarPath, "-C", work,
    "oci-layout", "index.json", "manifest.json", "blobs",
  ]);
  await chmod(tarPath, 0o600);
  const binding: DockerOciImageBinding = {
    schema: DOCKER_OCI_IMAGE_BINDING_SCHEMA,
    configDigest,
    configSize: configBytes.byteLength,
    configJson,
    manifestDigest,
    manifestMediaType: OCI_MANIFEST_MEDIA_TYPE,
    manifestSize: manifestBytes.byteLength,
    manifestJson,
    os: "linux",
    architecture: "amd64",
    user: launch.user,
    entrypoint: [...launch.entrypoint],
    cmd: [...launch.cmd],
    rootFsLayers: [...diffIds],
  };
  return {
    tarPath,
    configDigest,
    manifestDigest,
    manifestSize: manifestBytes.byteLength,
    configSize: configBytes.byteLength,
    diffIds,
    entrypoint: [...launch.entrypoint],
    cmd: [...launch.cmd],
    user: launch.user,
    binding,
  };
}

interface MockDaemonImage {
  Id: string;
  Descriptor?: { mediaType: string; digest: string; size: number } | null;
  Os: string;
  Architecture: string;
  Config: { User: string; Entrypoint: string[]; Cmd: string[] };
  RootFS: { Type: string; Layers: string[] };
}

interface MockDaemonState {
  daemonId: string;
  networkId: string;
  driver: string;
  driverStatus?: Array<[string, string]> | null;
  images: Record<string, MockDaemonImage>;
  containers: Array<{
    Id: string;
    Name: string;
    Image: string;
    ImageManifestDescriptor?: { mediaType: string; digest: string; size: number };
    Config: Record<string, unknown>;
    HostConfig: {
      Privileged: boolean;
      ReadonlyRootfs: boolean;
      PidMode: string;
      RestartPolicy: { Name: string };
      CapDrop: string[];
      LogConfig?: { Type: string; Config: Record<string, string> };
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
  }>;
  /** Every create call, including the probe that is removed again. */
  created?: Array<{ name: string; logConfig: { Type: string; Config: Record<string, string> } }>;
  injectLostCreateReply?: boolean;
  mutateCreatedConfigImage?: string | null;
  mutateCreatedImage?: string | null;
  mutateCreatedEnv?: string[] | null;
  mutateCreatedImageManifestDescriptor?: { mediaType: string; digest: string; size: number } | null;
  mutateInspectedImageId?: Record<string, string>;
}

async function createControllerHarness(
  t: TestContext,
  initialState: MockDaemonState,
) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "dii-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirs = {
    control: join(root, "control"),
    dockerConfig: join(root, "docker-config"),
    maintenance: join(root, "maintenance"),
    resources: join(root, "resources"),
    output: join(root, "output"),
    plan: join(root, "plan"),
    data: join(root, "data"),
  };
  for (const dir of Object.values(dirs)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const socket = join(root, "docker.sock");
  const server = createServer();
  server.listen(socket);
  await once(server, "listening");
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  );
  const statePath = join(root, "daemon-state.json");
  await writeFile(statePath, JSON.stringify(initialState, null, 2) + "\n", { mode: 0o600 });

  const dockerScript = join(root, "mock-docker.mjs");
  const scriptBody = `#!${process.execPath}
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";

const STATE_PATH = ${JSON.stringify(statePath)};
const read = () => JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
// Written beside it and renamed, so nobody reads half a file.
const write = (s) => {
  const next = STATE_PATH + "." + process.pid;
  fs.writeFileSync(next, JSON.stringify(s, null, 2) + "\\n", { mode: 0o600 });
  fs.renameSync(next, STATE_PATH);
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
};

const rawArgs = process.argv.slice(2);
let idx = 0;
while (idx < rawArgs.length && (rawArgs[idx] === "--host" || rawArgs[idx] === "--config")) idx += 2;
const args = rawArgs.slice(idx);
const state = read();

if (args[0] === "info") {
  const out = {
    ID: state.daemonId,
    Name: os.hostname(),
    OSType: "linux",
    Architecture: "x86_64",
    ServerVersion: "29.9.3",
    KernelVersion: "6.8.0-fixture",
    Driver: state.driver,
    CgroupVersion: "2",
    ...(state.driverStatus !== undefined ? { DriverStatus: state.driverStatus } : {}),
  };
  process.stdout.write(JSON.stringify(out) + "\\n");
  process.exit(0);
}
if (args[0] === "network" && args[1] === "inspect") {
  if (args[2] !== state.networkId) process.exit(1);
  process.stdout.write(JSON.stringify([{ Id: state.networkId, Driver: "bridge", Scope: "local" }]) + "\\n");
  process.exit(0);
}
if (args[0] === "container" && args[1] === "ls") {
  process.stdout.write(state.containers.map((c) => c.Id).join("\\n") + (state.containers.length ? "\\n" : ""));
  process.exit(0);
}
if (args[0] === "inspect") {
  const typeIdx = args.indexOf("--type");
  const inspectType = typeIdx >= 0 ? args[typeIdx + 1] : "container";
  const fmtIdx = args.indexOf("--format");
  const ids = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--type" || args[i] === "--format") { i++; continue; }
    ids.push(args[i]);
  }
  if (inspectType === "image") {
    const out = [];
    for (const id of ids) {
      const img = state.images[id];
      if (!img) {
        process.stderr.write("Error: No such image: " + id + "\\n");
        process.exit(1);
      }
      const copy = JSON.parse(JSON.stringify(img));
      if (state.mutateInspectedImageId && state.mutateInspectedImageId[id]) {
        copy.Id = state.mutateInspectedImageId[id];
      }
      out.push(copy);
    }
    process.stdout.write(JSON.stringify(out) + "\\n");
    process.exit(0);
  }
  const rows = ids.map((id) => state.containers.find((c) => c.Id === id)).filter(Boolean);
  if (rows.length !== ids.length) process.exit(1);
  if (fmtIdx >= 0) {
    const fmt = args[fmtIdx + 1] || "";
    for (const row of rows) {
      const selected = fmt.includes("(eq .Name " + JSON.stringify(row.Name) + ")");
      const projected = selected
        ? { Id: row.Id, Name: row.Name, Mounts: row.Mounts, Image: row.Image, Config: row.Config, HostConfig: row.HostConfig, State: row.State }
        : { Id: row.Id, Name: row.Name, Mounts: row.Mounts };
      process.stdout.write(JSON.stringify(projected) + "\\n");
    }
  } else {
    process.stdout.write(JSON.stringify(rows) + "\\n");
  }
  process.exit(0);
}
if (args[0] === "container" && args[1] === "create") {
  let name = "", hostname = "", user = "", entrypoint = "";
  const labels = {}, mounts = [], logConfig = { Type: "json-file", Config: {} }, ports = {};
  for (const [i, a] of args.entries()) if (a === "--publish") {
    const [ip, host, inside] = args[i + 1].split(":");
    (ports[inside + "/tcp"] ??= []).push({ HostIp: ip, HostPort: host });
  }
  let i = 2;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "--pull=never" || a === "--read-only" || a === "--cap-drop=ALL" ||
        a === "--security-opt=no-new-privileges" || a === "--restart=no") continue;
    if (a.startsWith("--log-driver=")) { logConfig.Type = a.slice(13); continue; }
    if (a.startsWith("--log-opt=")) { const [k, v] = a.slice(10).split("="); logConfig.Config[k] = v; continue; }
    if (a === "--name") { name = args[++i]; continue; }
    if (a === "--hostname") { hostname = args[++i]; continue; }
    if (a === "--user") { user = args[++i]; continue; }
    if (a === "--network" || a === "--publish") { i++; continue; }
    if (a === "--label") {
      const kv = args[++i];
      const eq = kv.indexOf("=");
      labels[kv.slice(0, eq)] = kv.slice(eq + 1);
      continue;
    }
    if (a === "--mount") {
      const kv = Object.fromEntries(args[++i].split(",").map((p) => p.includes("=") ? p.split("=") : [p, "true"]));
      mounts.push({ Source: kv.src, Destination: kv.dst, RW: kv.readonly !== "true" });
      continue;
    }
    if (a === "--entrypoint") { entrypoint = args[++i]; continue; }
    break;
  }
  const imageArg = args[i++];
  const cmd = args.slice(i);
  const img = state.images[imageArg];
  if (!img) {
    process.stderr.write("Error: No such image: " + imageArg + "\\n");
    process.exit(1);
  }
  if (state.containers.some((c) => c.Name === "/" + name)) {
    process.stderr.write("conflict\\n");
    process.exit(1);
  }
  const cid = crypto.createHash("sha256").update(name + ":" + imageArg + ":" + state.containers.length).digest("hex");
  const effectiveImage = state.mutateCreatedImage ?? img.Id;
  const effectiveConfigImage = state.mutateCreatedConfigImage ?? imageArg;
  const cfg = {
    Image: effectiveConfigImage,
    Entrypoint: [entrypoint],
    Cmd: cmd,
    User: user,
    Hostname: hostname,
    Labels: labels,
    ...(state.mutateCreatedEnv ? { Env: state.mutateCreatedEnv } : {}),
  };
  const effectiveDescriptor = state.mutateCreatedImageManifestDescriptor !== undefined
    ? state.mutateCreatedImageManifestDescriptor
    : (img.Descriptor ?? null);
  const row = {
    Id: cid,
    Name: "/" + name,
    Image: effectiveImage,
    ...(effectiveDescriptor ? { ImageManifestDescriptor: effectiveDescriptor } : {}),
    Config: cfg,
    HostConfig: {
      Privileged: false,
      ReadonlyRootfs: true,
      PidMode: "",
      RestartPolicy: { Name: "no" },
      CapDrop: ["ALL"],
      NetworkMode: args[args.indexOf("--network") + 1],
      PortBindings: ports,
      LogConfig: logConfig,
    },
    Mounts: mounts,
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
  };
  state.containers.push(row);
  (state.created ??= []).push({ name, logConfig });
  const lost = !name.includes("-pf-") && Boolean(state.injectLostCreateReply);
  if (lost) state.injectLostCreateReply = false;
  write(state);
  if (lost) {
    process.stderr.write("simulated lost create reply\\n");
    process.exit(1);
  }
  process.stdout.write(cid + "\\n");
  process.exit(0);
}
if (args[0] === "container" && args[1] === "start") {
  const row = state.containers.find((c) => c.Id === args[args.length - 1]);
  if (!row) process.exit(1);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  row.State.Status = "running";
  row.State.Running = true;
  row.State.Pid = child.pid;
  row.State.ExitCode = 0;
  row.State.StartedAt = new Date().toISOString();
  write(state);
  process.stdout.write(row.Id + "\\n");
  process.exit(0);
}
if (args[0] === "container" && args[1] === "stop") {
  const row = state.containers.find((c) => c.Id === args[args.length - 1]);
  if (!row) process.exit(1);
  if (row.State.Pid > 0 && alive(row.State.Pid)) {
    try { process.kill(row.State.Pid, "SIGTERM"); } catch {}
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && alive(row.State.Pid)) sleep(20);
    if (alive(row.State.Pid)) {
      try { process.kill(row.State.Pid, "SIGKILL"); } catch {}
      sleep(50);
    }
  }
  row.State.Status = "exited";
  row.State.Running = false;
  row.State.Pid = 0;
  row.State.ExitCode = 0;
  write(state);
  process.stdout.write(row.Id + "\\n");
  process.exit(0);
}
if (args[0] === "container" && args[1] === "rm") {
  const id = args[args.length - 1];
  const pos = state.containers.findIndex((c) => c.Id === id);
  if (pos < 0) process.exit(1);
  state.containers.splice(pos, 1);
  write(state);
  process.stdout.write(id + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected docker args: " + JSON.stringify(args) + "\\n");
process.exit(1);
`;
  await writeFile(dockerScript, scriptBody, { mode: 0o700 });
  const docker = await realpath(dockerScript);
  const dockerSha256 = hash(await readFile(docker));
  t.after(async () => {
    try {
      const s = JSON.parse(await readFile(statePath, "utf8")) as MockDaemonState;
      for (const c of s.containers) {
        if (c.State.Pid > 0) {
          try { process.kill(c.State.Pid, "SIGKILL"); } catch {}
        }
      }
    } catch {}
  });
  const holder = await processIdentity(process.pid);
  assert(holder);
  const installationId = "docker29-identity-fixture";
  const lease = await acquireOperation(
    dirs.control,
    "op-docker29-identity",
    installationId,
    { kind: "test" },
    holder.pidNamespace,
  );
  const readState = async () =>
    JSON.parse(await readFile(statePath, "utf8")) as MockDaemonState;
  const writeState = async (next: MockDaemonState) =>
    writeFile(statePath, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  const makeTarget = (containers: InstalledContainer[]): InstalledTarget => ({
    installationId,
    daemonId: initialState.daemonId,
    docker,
    dockerSha256,
    socket,
    dockerConfig: dirs.dockerConfig,
    stateRoot: root,
    maintenanceDirectory: dirs.maintenance,
    resourceDirectory: dirs.resources,
    outputDirectory: dirs.output,
    cwd: root,
    environment: { HOME: process.env.HOME },
    containers,
    hostWriters: [],
    allowedReadOnlyRoots: [dirs.plan],
    allowedWritableRoots: [dirs.data],
  });
  const makeSpec = (
    name: string,
    imageId: string,
    argv: string[],
    configImageForDigest = imageId,
  ): InstalledContainer => {
    const cfg = {
      Image: configImageForDigest,
      Entrypoint: [argv[0]!],
      Cmd: argv.slice(1),
      User: "1000:1000",
      Hostname: name,
      Labels: {
        "io.pirate.installation": installationId,
        "io.pirate.resource": "application",
      },
    };
    return {
      key: "application",
      name,
      imageId,
      configurationDigest: canonicalDigest(cfg),
      ingress: true,
      user: "1000:1000",
      argv,
      roles: ["application"],
      network: initialState.networkId,
      ports: [{ ip: "127.0.0.1", host: 18443, container: 8443 }],
      mounts: [
        { source: dirs.plan, target: dirs.plan, readOnly: true },
        { source: dirs.data, target: dirs.data, readOnly: false },
      ],
    };
  };
  return { root, dirs, lease, readState, writeState, makeTarget, makeSpec, installationId };
}

test("classifyDockerStoreMode authoritatively distinguishes classic overlay2 vs containerd snapshotter and fails closed on ambiguity", () => {
  assert.equal(classifyDockerStoreMode({ Driver: "overlay2" }), DOCKER_STORE_CLASSIC);
  assert.equal(
    classifyDockerStoreMode({
      Driver: "overlay2",
      DriverStatus: [["Backing Filesystem", "extfs"], ["Supports d_type", "true"]],
    }),
    DOCKER_STORE_CLASSIC,
  );
  assert.equal(
    classifyDockerStoreMode({
      Driver: "overlayfs",
      DriverStatus: [["driver-type", CONTAINERD_SNAPSHOTTER_DRIVER_TYPE]],
    }),
    DOCKER_STORE_CONTAINERD,
  );
  for (const ambiguous of [
    null,
    {},
    { Driver: "" },
    { Driver: "overlayfs" },
    { Driver: "overlayfs", DriverStatus: [] },
    { Driver: "overlay2", DriverStatus: [["driver-type", CONTAINERD_SNAPSHOTTER_DRIVER_TYPE]] },
    { Driver: "overlayfs", DriverStatus: [["driver-type", "io.containerd.snapshotter.v2"]] },
    {
      Driver: "overlayfs",
      DriverStatus: [
        ["driver-type", CONTAINERD_SNAPSHOTTER_DRIVER_TYPE],
        ["driver-type", "other"],
      ],
    },
    { Driver: "vfs" },
    { Driver: "overlayfs", DriverStatus: ["bad-entry"] },
  ]) {
    assert.throws(() => classifyDockerStoreMode(ambiguous), /docker_store_mode_ambiguous/);
  }
});

test("OCI-hybrid tar derivation and cryptographic binding verification enforce exact manifest, config, layers, and launch fields", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "dii-tar-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const launch = {
    user: "1000:1000",
    entrypoint: ["/opt/pirate/releases/gen1/toolchain/node"],
    cmd: ["/opt/pirate/releases/gen1/full-launch.mjs", "/var/lib/pirate/state/configuration/web2-launch.json"],
  };
  const fx = await buildOciHybridTarFixture(root, "valid", launch);
  const tarBytes = await readFile(fx.tarPath);
  const fromFile = await deriveDockerOciImageBindingFromTarFile(fx.tarPath, fx.configDigest, hash(tarBytes));
  const fromBytes = await deriveDockerOciImageBindingFromTarBytes(tarBytes, fx.configDigest);
  async function* chunkedTar(buf: Buffer, step: number) {
    for (let off = 0; off < buf.byteLength; off += step) {
      yield buf.subarray(off, Math.min(off + step, buf.byteLength));
    }
  }
  const fromStream = await deriveDockerOciImageBindingFromTarStream(chunkedTar(tarBytes, 13), fx.configDigest);
  await assert.rejects(
    deriveDockerOciImageBindingFromTarFile(fx.tarPath, fx.configDigest, hash("wrong-tar-pin")),
    /oci_tar_pin_mismatch/,
  );

  // Fail closed on 1-byte corrupted layer payload (exact same size!) across file, buffer, and streaming paths
  const corruptLayer = await buildOciHybridTarFixture(root, "corruptlayer", launch, { corruptLayerByte: true });
  const corruptBytes = await readFile(corruptLayer.tarPath);
  await assert.rejects(deriveDockerOciImageBindingFromTarFile(corruptLayer.tarPath), /oci_tar_layer_digest_mismatch/);
  await assert.rejects(deriveDockerOciImageBindingFromTarBytes(corruptBytes), /oci_tar_layer_digest_mismatch/);
  await assert.rejects(deriveDockerOciImageBindingFromTarStream(chunkedTar(corruptBytes, 13)), /oci_tar_layer_digest_mismatch/);
  const fromBlobs = buildDockerOciImageBindingFromBlobs({
    manifestJson: fx.binding.manifestJson,
    configJson: fx.binding.configJson,
    expectedConfigDigest: fx.configDigest,
    expectedUser: fx.user,
    expectedArgv: [...fx.entrypoint, ...fx.cmd],
  });
  assert.deepEqual(fromFile, fx.binding);
  assert.deepEqual(fromBytes, fx.binding);
  assert.deepEqual(fromStream, fx.binding);
  assert.deepEqual(fromBlobs, fx.binding);
  assert.throws(
    () => buildDockerOciImageBindingFromBlobs({
      manifestJson: fx.binding.manifestJson,
      configJson: fx.binding.configJson,
      expectedConfigDigest: "sha256:" + hash("other-config"),
    }),
    /oci_binding_config_digest_mismatch/,
  );

  const storeDir = join(root, "resources");
  await mkdir(storeDir, { mode: 0o700 });
  const firstWrite = await writeDockerOciImageBinding(storeDir, fromFile);
  assert.equal(firstWrite.status, "created");
  const secondWrite = await writeDockerOciImageBinding(storeDir, fromFile);
  assert.equal(secondWrite.status, "reused");
  const loaded = await readDockerOciImageBinding(storeDir, fx.configDigest);
  assert.deepEqual(loaded, fromFile);
  assert.equal(await readDockerOciImageBinding(storeDir, "sha256:" + hash("absent")), null);

  // Strict raw byte equality on binding readback and EEXIST reuse (refuse reordered keys / whitespace-only drift)
  const canonicalRaw = await readFile(firstWrite.path, "utf8");
  for (const byteDrift of [
    JSON.stringify(Object.fromEntries(Object.entries(fromFile).reverse())) + "\n",
    JSON.stringify(fromFile, null, 2) + "\n",
  ]) {
    await writeFile(firstWrite.path, byteDrift, { mode: 0o600 });
    await assert.rejects(readDockerOciImageBinding(storeDir, fx.configDigest), /oci_binding_canonical_mismatch/);
    await assert.rejects(writeDockerOciImageBinding(storeDir, fromFile), /oci_image_binding_conflict/);
  }
  await writeFile(firstWrite.path, canonicalRaw, { mode: 0o600 });
  assert.equal((await writeDockerOciImageBinding(storeDir, fromFile)).status, "reused");

  // Strict duplicate-key JSON refusal
  assert.throws(() => parseStrictJson('{"a":1,"a":2}'), /docker_identity_json_invalid/);
  assert.throws(() => parseStrictJson('{"a":1,"\\u0061":2}'), /docker_identity_json_invalid/);

  // Fail closed on unsafe tar member paths (matching web2-release-shipment-cli.py safe())
  for (const unsafeName of ["../escape", "/abs/path", ".git/HEAD", "a\\b", "bad\nname"]) {
    const badTar = Buffer.alloc(1536);
    badTar.write(unsafeName, 0, "utf8");
    badTar.write("00000000000\0", 124, "ascii");
    badTar[156] = 0x30;
    await assert.rejects(deriveDockerOciImageBindingFromTarBytes(badTar), /oci_tar_member_unsafe/);
  }

  // Fail closed on tagged index.json, wrong config digest, and reversed layer order in tar
  const tagged = await buildOciHybridTarFixture(root, "tagged", launch, {
    indexAnnotations: { "org.opencontainers.image.ref.name": "pirate:latest" },
  });
  await assert.rejects(deriveDockerOciImageBindingFromTarFile(tagged.tarPath), /oci_tar_tag_refused/);

  const wrongCfg = await buildOciHybridTarFixture(root, "wrongcfg", launch, {
    manifestConfigDigestOverride: "sha256:" + hash("wrong-config"),
  });
  await assert.rejects(deriveDockerOciImageBindingFromTarFile(wrongCfg.tarPath));

  const reversedLayers = await buildOciHybridTarFixture(root, "revlayers", launch, {
    reverseManifestLayers: true,
  });
  await assert.rejects(deriveDockerOciImageBindingFromTarFile(reversedLayers.tarPath));

  // Fail closed on binding field mutations
  assert.throws(
    () => verifyDockerOciImageBinding({ ...fromFile, manifestSize: fromFile.manifestSize + 1 }, { configDigest: fx.configDigest }),
    /oci_binding_manifest_size_mismatch/,
  );
  assert.throws(
    () => verifyDockerOciImageBinding({ ...fromFile, rootFsLayers: [...fromFile.rootFsLayers].reverse() }, { configDigest: fx.configDigest }),
    /oci_binding_layers_mismatch/,
  );
  assert.throws(
    () => verifyDockerOciImageBinding(fromFile, { configDigest: fx.configDigest, user: "2000:2000" }),
    /oci_binding_launch_mismatch/,
  );
  assert.throws(
    () => verifyDockerOciImageBinding(fromFile, { configDigest: fx.configDigest, argv: ["/opt/pirate/other"] }),
    /oci_binding_launch_mismatch/,
  );

  // Daemon image verification fail-closed checks
  const validDaemonImg = {
    Id: fx.manifestDigest,
    Descriptor: { mediaType: OCI_MANIFEST_MEDIA_TYPE, digest: fx.manifestDigest, size: fx.manifestSize },
    Os: "linux",
    Architecture: "amd64",
    Config: { User: fx.user, Entrypoint: fx.entrypoint, Cmd: fx.cmd },
    RootFS: { Type: "layers", Layers: fx.diffIds },
  };
  const verifiedContainerd = verifyDaemonImageForSpec({
    storeMode: DOCKER_STORE_CONTAINERD,
    canonicalImageId: fx.configDigest,
    binding: fromFile,
    daemonImage: validDaemonImg,
    expectedLaunch: { user: fx.user, argv: [...fx.entrypoint, ...fx.cmd] },
  });
  assert.equal(verifiedContainerd.canonicalImageId, fx.configDigest);
  assert.equal(verifiedContainerd.daemonImageId, fx.manifestDigest);

  // Classic daemon returning manifest ID or OCI Descriptor must fail closed
  assert.throws(
    () => verifyDaemonImageForSpec({ storeMode: DOCKER_STORE_CLASSIC, canonicalImageId: fx.configDigest, binding: null, daemonImage: { Id: fx.manifestDigest } }),
    /classic_daemon_image_id_mismatch/,
  );
  assert.throws(
    () => verifyDaemonImageForSpec({ storeMode: DOCKER_STORE_CLASSIC, canonicalImageId: fx.configDigest, binding: null, daemonImage: { Id: fx.configDigest, Descriptor: validDaemonImg.Descriptor } }),
    /classic_daemon_unexpected_oci_descriptor/,
  );

  // Containerd daemon fail-closed checks: wrong Descriptor size/mediaType, unmapped ID, wrong layer order/count, wrong launch fields
  assert.throws(
    () => verifyDaemonImageForSpec({ storeMode: DOCKER_STORE_CONTAINERD, canonicalImageId: fx.configDigest, binding: null, daemonImage: validDaemonImg }),
    /containerd_image_binding_required/,
  );
  assert.throws(
    () => verifyDaemonImageForSpec({ storeMode: DOCKER_STORE_CONTAINERD, canonicalImageId: fx.configDigest, binding: fromFile, daemonImage: { ...validDaemonImg, Id: "sha256:" + hash("unmapped") } }),
    /containerd_daemon_image_id_mismatch/,
  );
  assert.throws(
    () => verifyDaemonImageForSpec({ storeMode: DOCKER_STORE_CONTAINERD, canonicalImageId: fx.configDigest, binding: fromFile, daemonImage: { ...validDaemonImg, Descriptor: { ...validDaemonImg.Descriptor, size: fx.manifestSize + 1 } } }),
    /containerd_daemon_descriptor_mismatch/,
  );
  assert.throws(
    () => verifyDaemonImageForSpec({ storeMode: DOCKER_STORE_CONTAINERD, canonicalImageId: fx.configDigest, binding: fromFile, daemonImage: { ...validDaemonImg, Descriptor: { ...validDaemonImg.Descriptor, mediaType: "application/vnd.docker.distribution.manifest.v2+json" } } }),
    /containerd_daemon_descriptor_mismatch/,
  );
  assert.throws(
    () => verifyDaemonImageForSpec({ storeMode: DOCKER_STORE_CONTAINERD, canonicalImageId: fx.configDigest, binding: fromFile, daemonImage: { ...validDaemonImg, RootFS: { Type: "layers", Layers: [...fx.diffIds].reverse() } } }),
    /containerd_daemon_layers_mismatch/,
  );
  assert.throws(
    () => verifyDaemonImageForSpec({ storeMode: DOCKER_STORE_CONTAINERD, canonicalImageId: fx.configDigest, binding: fromFile, daemonImage: { ...validDaemonImg, RootFS: { Type: "layers", Layers: fx.diffIds.slice(0, 2) } } }),
    /containerd_daemon_layers_mismatch/,
  );
  assert.throws(
    () => verifyDaemonImageForSpec({ storeMode: DOCKER_STORE_CONTAINERD, canonicalImageId: fx.configDigest, binding: fromFile, daemonImage: { ...validDaemonImg, Architecture: "arm64" } }),
    /containerd_daemon_platform_mismatch/,
  );
  assert.throws(
    () => verifyDaemonImageForSpec({ storeMode: DOCKER_STORE_CONTAINERD, canonicalImageId: fx.configDigest, binding: fromFile, daemonImage: { ...validDaemonImg, Config: { ...validDaemonImg.Config, User: "0:0" } } }),
    /containerd_daemon_launch_mismatch/,
  );

  // Config.Image projection never mutates input and rejects wrong Config.Image
  const rawCfg = { Image: fx.manifestDigest, Hostname: "app", User: fx.user };
  const projected = canonicalContainerConfigDigest(rawCfg, verifiedContainerd);
  assert.equal(rawCfg.Image, fx.manifestDigest);
  assert.equal(projected, canonicalDigest({ Image: fx.configDigest, Hostname: "app", User: fx.user }));
  assert.throws(
    () => canonicalContainerConfigDigest({ ...rawCfg, Image: fx.configDigest }, verifiedContainerd),
    /container_config_image_mismatch/,
  );
});

test("createLocalController runs full create, inspect, start, stop, retire, preflight, and upgrade reconcile on both classic overlay2 and Docker 29 containerd store", async (t) => {
  const tarRoot = await mkdtemp(join(await realpath(tmpdir()), "dii-e2e-"));
  t.after(() => rm(tarRoot, { recursive: true, force: true }));
  const gen1Launch = {
    user: "1000:1000",
    entrypoint: ["/opt/pirate/releases/gen1/toolchain/node"],
    cmd: ["/opt/pirate/releases/gen1/full-launch.mjs", "/var/lib/pirate/state/configuration/web2-launch.json"],
  };
  const gen2Launch = {
    user: "1000:1000",
    entrypoint: ["/opt/pirate/releases/gen2/toolchain/node"],
    cmd: ["/opt/pirate/releases/gen2/full-launch.mjs", "/var/lib/pirate/state/configuration/web2-launch.json"],
  };
  const gen1 = await buildOciHybridTarFixture(tarRoot, "gen1", gen1Launch);
  const gen2 = await buildOciHybridTarFixture(tarRoot, "gen2", gen2Launch);
  const networkId = hash("bridge-network-docker29");

  for (const mode of [DOCKER_STORE_CLASSIC, DOCKER_STORE_CONTAINERD] as const) {
    const isContainerd = mode === DOCKER_STORE_CONTAINERD;
    const daemonImages: Record<string, MockDaemonImage> = {};
    for (const fx of [gen1, gen2]) {
      if (isContainerd) {
        daemonImages[fx.manifestDigest] = {
          Id: fx.manifestDigest,
          Descriptor: {
            mediaType: OCI_MANIFEST_MEDIA_TYPE,
            digest: fx.manifestDigest,
            size: fx.manifestSize,
          },
          Os: "linux",
          Architecture: "amd64",
          Config: { User: fx.user, Entrypoint: fx.entrypoint, Cmd: fx.cmd },
          RootFS: { Type: "layers", Layers: fx.diffIds },
        };
      } else {
        daemonImages[fx.configDigest] = {
          Id: fx.configDigest,
          Os: "linux",
          Architecture: "amd64",
          Config: { User: fx.user, Entrypoint: fx.entrypoint, Cmd: fx.cmd },
          RootFS: { Type: "layers", Layers: fx.diffIds },
        };
      }
    }
    const h = await createControllerHarness(t, {
      daemonId: `daemon-${mode}`,
      networkId,
      driver: isContainerd ? "overlayfs" : "overlay2",
      driverStatus: isContainerd
        ? [["driver-type", CONTAINERD_SNAPSHOTTER_DRIVER_TYPE]]
        : [["Backing Filesystem", "extfs"]],
      images: daemonImages,
      containers: [],
    });
    if (isContainerd) {
      const gen1TarSha = hash(await readFile(gen1.tarPath));
      const bind1 = await runDockerImageIdentityCli([
        "--action", "bind-tar", "--tar", gen1.tarPath,
        "--config-digest", gen1.configDigest, "--resource-dir", h.dirs.resources,
        "--tar-sha256", gen1TarSha,
      ]);
      assert.equal(bind1.status, "created");
      assert.equal(bind1.configDigest, gen1.configDigest);
      assert.equal(bind1.manifestDigest, gen1.manifestDigest);
      const bind1Reuse = await runDockerImageIdentityCli([
        "--action", "bind-tar", "--tar", gen1.tarPath,
        "--config-digest", gen1.configDigest, "--resource-dir", h.dirs.resources,
        "--tar-sha256", gen1TarSha,
      ]);
      assert.equal(bind1Reuse.status, "reused");
      const verified1 = await runDockerImageIdentityCli([
        "--action", "verify-binding", "--resource-dir", h.dirs.resources, "--config-digest", gen1.configDigest,
      ]);
      assert.equal(verified1.bindingSha256, bind1.bindingSha256);
      await assert.rejects(
        runDockerImageIdentityCli([
          "--action", "verify-binding", "--resource-dir", h.dirs.resources, "--config-digest", "sha256:" + hash("absent-binding"),
        ]),
        /oci_binding_missing/,
      );
    }
    const gen1Spec = h.makeSpec("pirate-gen1", gen1.configDigest, [...gen1.entrypoint, ...gen1.cmd]);
    const gen2Spec = h.makeSpec("pirate-gen2", gen2.configDigest, [...gen2.entrypoint, ...gen2.cmd]);
    const assertCurrent = async () => { await h.lease.assertHeld(); };

    // Gen-1 create, inspect, start
    const c1 = await createLocalController(h.makeTarget([gen1Spec]), h.lease);
    try {
      const created = await c1.create(AbortSignal.timeout(30_000), assertCurrent);
      assert.equal(created.resources.length, 1);
      assert.equal(created.resources[0]!.actual.Image, isContainerd ? gen1.manifestDigest : gen1.configDigest);
      assert.equal(created.resources[0]!.actual.Config.Image, isContainerd ? gen1.manifestDigest : gen1.configDigest);
      assert.equal(created.resources[0]!.spec.imageId, gen1.configDigest);

      const started = await c1.start(AbortSignal.timeout(30_000), assertCurrent);
      assert.equal(started.resources[0]!.actual.State.Running, true);
    } finally {
      await c1.dispose();
    }

    // A container that an earlier release made has no log limits of its own. It
    // must still be recognized, stopped and retired below.
    const older = await h.readState();
    assert.equal(older.containers.length, 1);
    older.containers[0]!.HostConfig.LogConfig = { Type: "json-file", Config: {} };
    await h.writeState(older);

    // Gen-2 preflight while gen-1 is running: on containerd, refuse before bind-tar, then bind-tar + verify-binding -> succeed
    const c2 = await createLocalController(h.makeTarget([gen2Spec]), h.lease);
    try {
      if (isContainerd) {
        await assert.rejects(
          c2.preflightSuccessorForUpgrade(AbortSignal.timeout(30_000), assertCurrent),
          /containerd_image_binding_required/,
        );
        const gen2Bind = await runDockerImageIdentityCli([
          "--action", "bind-tar", "--tar", gen2.tarPath,
          "--config-digest", gen2.configDigest, "--resource-dir", h.dirs.resources,
          "--tar-sha256", hash(await readFile(gen2.tarPath)),
        ]);
        assert.equal(gen2Bind.status, "created");
        const gen2Verified = await runDockerImageIdentityCli([
          "--action", "verify-binding", "--resource-dir", h.dirs.resources, "--config-digest", gen2.configDigest,
        ]);
        assert.equal(gen2Verified.bindingSha256, gen2Bind.bindingSha256);
      }
      const preflight = await c2.preflightSuccessorForUpgrade(AbortSignal.timeout(30_000), assertCurrent);
      assert.deepEqual(preflight.verified, [{
        key: "application",
        imageId: gen2.configDigest,
        configurationDigest: gen2Spec.configurationDigest,
      }]);
    } finally {
      await c2.dispose();
    }

    // Stop and retire gen-1 under maintenance guard
    const c1Stop = await createLocalController(h.makeTarget([gen1Spec]), h.lease);
    try {
      await c1Stop.stop(AbortSignal.timeout(30_000), assertCurrent);
      await c1Stop.retireStopped(AbortSignal.timeout(30_000), assertCurrent);
      await unlink(join(h.dirs.maintenance, "maintenance-guard.json"));
    } finally {
      await c1Stop.dispose();
    }

    // Reconcile gen-2 creation with a simulated lost create reply, then retry and start
    const stateBeforeCreate = await h.readState();
    stateBeforeCreate.injectLostCreateReply = true;
    await h.writeState(stateBeforeCreate);

    const c2Reconcile = await createLocalController(h.makeTarget([gen2Spec]), h.lease);
    try {
      await assert.rejects(
        c2Reconcile.reconcileCreatedForUpgrade(AbortSignal.timeout(30_000), assertCurrent),
        /backend_command_failed_or_custody_uncertain/,
      );
      const reconciled = await c2Reconcile.reconcileCreatedForUpgrade(AbortSignal.timeout(30_000), assertCurrent);
      assert.equal(reconciled.anyAlreadyStarted, false);
      assert.equal(reconciled.resources[0]!.actual.Image, isContainerd ? gen2.manifestDigest : gen2.configDigest);
      assert.equal(reconciled.resources[0]!.spec.imageId, gen2.configDigest);

      const started2 = await c2Reconcile.start(AbortSignal.timeout(30_000), assertCurrent);
      assert.equal(started2.resources[0]!.actual.State.Running, true);
      await c2Reconcile.stop(AbortSignal.timeout(30_000), assertCurrent);
      await unlink(join(h.dirs.maintenance, "maintenance-guard.json"));
    } finally {
      await c2Reconcile.dispose();
    }

    // The first create, the preflight probe and the upgrade create all limit logs.
    const { created = [] } = await h.readState();
    assert.deepEqual(created.map((row) => row.name.replace(/-pf-[0-9a-f]+$/, "-probe")),
      ["pirate-gen1", "pirate-gen2-probe", "pirate-gen2"]);
    for (const { name, logConfig } of created)
      assert.deepEqual(logConfig, { Type: "json-file", Config: { "max-size": "50m", "max-file": "3" } }, name);
  }
});

test("createLocalController fails closed on classic/containerd mismatches, unmapped IDs, mutated Config.Image, and raw manifest configurationDigest", async (t) => {
  const tarRoot = await mkdtemp(join(await realpath(tmpdir()), "dii-fail-"));
  t.after(() => rm(tarRoot, { recursive: true, force: true }));
  const launch = {
    user: "1000:1000",
    entrypoint: ["/opt/pirate/releases/gen1/toolchain/node"],
    cmd: ["/opt/pirate/releases/gen1/full-launch.mjs", "/var/lib/pirate/state/configuration/web2-launch.json"],
  };
  const fx = await buildOciHybridTarFixture(tarRoot, "fail", launch);
  const networkId = hash("bridge-network-fail");

  // 1. Classic overlay2 daemon returning manifest ID on preflight or create -> refused
  const classicH = await createControllerHarness(t, {
    daemonId: "daemon-classic-mismatch",
    networkId,
    driver: "overlay2",
    images: {
      [fx.configDigest]: {
        Id: fx.configDigest,
        Os: "linux",
        Architecture: "amd64",
        Config: { User: fx.user, Entrypoint: fx.entrypoint, Cmd: fx.cmd },
        RootFS: { Type: "layers", Layers: fx.diffIds },
      },
    },
    containers: [],
    mutateInspectedImageId: { [fx.configDigest]: fx.manifestDigest },
  });
  const classicSpec = classicH.makeSpec("pirate-classic", fx.configDigest, [...fx.entrypoint, ...fx.cmd]);
  const assertClassic = async () => { await classicH.lease.assertHeld(); };
  const classicCtrl = await createLocalController(classicH.makeTarget([classicSpec]), classicH.lease);
  try {
    await assert.rejects(
      classicCtrl.preflightSuccessorForUpgrade(AbortSignal.timeout(30_000), assertClassic),
      /classic_daemon_image_id_mismatch/,
    );
    const st = await classicH.readState();
    st.mutateInspectedImageId = {};
    st.mutateCreatedImage = fx.manifestDigest;
    await classicH.writeState(st);
    await assert.rejects(
      classicCtrl.create(AbortSignal.timeout(30_000), assertClassic),
      /created_container_mismatch/,
    );
    // Classic daemon returning ImageManifestDescriptor on create/preflight must fail closed
    const stClassicDesc = await classicH.readState();
    stClassicDesc.containers = [];
    stClassicDesc.mutateCreatedImage = null;
    stClassicDesc.mutateCreatedImageManifestDescriptor = {
      mediaType: OCI_MANIFEST_MEDIA_TYPE,
      digest: fx.manifestDigest,
      size: fx.manifestSize,
    };
    await classicH.writeState(stClassicDesc);
    await assert.rejects(
      classicCtrl.preflightSuccessorForUpgrade(AbortSignal.timeout(30_000), assertClassic),
      /successor_daemon_config_digest_mismatch/,
    );
    await assert.rejects(
      classicCtrl.create(AbortSignal.timeout(30_000), assertClassic),
      /created_container_mismatch/,
    );
  } finally {
    await classicCtrl.dispose();
  }

  // 2. Containerd daemon without binding (unmapped ID) -> refused
  const unmappedH = await createControllerHarness(t, {
    daemonId: "daemon-containerd-unmapped",
    networkId,
    driver: "overlayfs",
    driverStatus: [["driver-type", CONTAINERD_SNAPSHOTTER_DRIVER_TYPE]],
    images: {
      [fx.manifestDigest]: {
        Id: fx.manifestDigest,
        Descriptor: { mediaType: OCI_MANIFEST_MEDIA_TYPE, digest: fx.manifestDigest, size: fx.manifestSize },
        Os: "linux",
        Architecture: "amd64",
        Config: { User: fx.user, Entrypoint: fx.entrypoint, Cmd: fx.cmd },
        RootFS: { Type: "layers", Layers: fx.diffIds },
      },
    },
    containers: [],
  });
  const unmappedSpec = unmappedH.makeSpec("pirate-unmapped", fx.configDigest, [...fx.entrypoint, ...fx.cmd]);
  const assertUnmapped = async () => { await unmappedH.lease.assertHeld(); };
  const unmappedCtrl = await createLocalController(unmappedH.makeTarget([unmappedSpec]), unmappedH.lease);
  try {
    await assert.rejects(
      unmappedCtrl.create(AbortSignal.timeout(30_000), assertUnmapped),
      /containerd_image_binding_required/,
    );
    await assert.rejects(
      unmappedCtrl.preflightSuccessorForUpgrade(AbortSignal.timeout(30_000), assertUnmapped),
      /containerd_image_binding_required/,
    );
  } finally {
    await unmappedCtrl.dispose();
  }

  // 3. Containerd daemon with binding: refuse mutated Config.Image, raw manifest configurationDigest, and ambiguous DriverStatus
  await writeDockerOciImageBinding(unmappedH.dirs.resources, fx.binding);

  // 3a. configurationDigest computed with manifestDigest instead of canonical configDigest -> refused
  const rawManifestDigestSpec = unmappedH.makeSpec(
    "pirate-raw-digest",
    fx.configDigest,
    [...fx.entrypoint, ...fx.cmd],
    fx.manifestDigest,
  );
  const rawDigestCtrl = await createLocalController(unmappedH.makeTarget([rawManifestDigestSpec]), unmappedH.lease);
  try {
    await assert.rejects(
      rawDigestCtrl.preflightSuccessorForUpgrade(AbortSignal.timeout(30_000), assertUnmapped),
      /successor_daemon_config_digest_mismatch/,
    );
  } finally {
    await rawDigestCtrl.dispose();
  }

  // 3b. Daemon mutates Config.Image to canonical configDigest or mutates Env -> refused
  const mutState = await unmappedH.readState();
  mutState.mutateCreatedConfigImage = fx.configDigest;
  await unmappedH.writeState(mutState);
  const mutCtrl = await createLocalController(unmappedH.makeTarget([unmappedSpec]), unmappedH.lease);
  try {
    await assert.rejects(
      mutCtrl.preflightSuccessorForUpgrade(AbortSignal.timeout(30_000), assertUnmapped),
      /successor_daemon_config_digest_mismatch/,
    );
    const envState = await unmappedH.readState();
    envState.mutateCreatedConfigImage = null;
    envState.mutateCreatedEnv = ["DRIFT=1"];
    await unmappedH.writeState(envState);
    await assert.rejects(
      mutCtrl.preflightSuccessorForUpgrade(AbortSignal.timeout(30_000), assertUnmapped),
      /successor_daemon_config_digest_mismatch/,
    );
    // 3b-ii. Containerd ImageManifestDescriptor drift (wrong digest, size, mediaType) fails closed on preflight, create, and existing-row + missing-row reconcile
    const unmappedEvidencePath = join(unmappedH.dirs.resources, evidenceId(unmappedSpec.key) + ".json");
    for (const badDesc of [
      { mediaType: OCI_MANIFEST_MEDIA_TYPE, digest: "sha256:" + hash("wrong-desc"), size: fx.manifestSize },
      { mediaType: OCI_MANIFEST_MEDIA_TYPE, digest: fx.manifestDigest, size: fx.manifestSize + 1 },
      { mediaType: "application/vnd.docker.distribution.manifest.v2+json", digest: fx.manifestDigest, size: fx.manifestSize },
    ]) {
      const descState = await unmappedH.readState();
      descState.containers = [];
      descState.mutateCreatedEnv = null;
      descState.mutateCreatedImageManifestDescriptor = badDesc;
      await unmappedH.writeState(descState);
      await assert.rejects(
        mutCtrl.preflightSuccessorForUpgrade(AbortSignal.timeout(30_000), assertUnmapped),
        /successor_daemon_config_digest_mismatch/,
      );
      await assert.rejects(
        mutCtrl.create(AbortSignal.timeout(30_000), assertUnmapped),
        /created_container_mismatch/,
      );
      // Leave the existing container with drifted ImageManifestDescriptor on disk (and missing evidence file)
      // to exercise lost-create adoption: reconcileCreatedForUpgrade MUST refuse BEFORE adopting/writing evidence.
      const existingDriftState = await unmappedH.readState();
      assert.equal(existingDriftState.containers.length, 1);
      await assert.rejects(readFile(unmappedEvidencePath, "utf8"), { code: "ENOENT" });
      await assert.rejects(
        mutCtrl.reconcileCreatedForUpgrade(AbortSignal.timeout(30_000), assertUnmapped),
        /container_identity_or_config_conflict/,
      );
      await assert.rejects(readFile(unmappedEvidencePath, "utf8"), { code: "ENOENT" });
      // Also verify create-missing path refuses drifted ImageManifestDescriptor without writing evidence
      existingDriftState.containers = [];
      await unmappedH.writeState(existingDriftState);
      await assert.rejects(
        mutCtrl.reconcileCreatedForUpgrade(AbortSignal.timeout(30_000), assertUnmapped),
        /created_container_mismatch/,
      );
      await assert.rejects(readFile(unmappedEvidencePath, "utf8"), { code: "ENOENT" });
    }
    // 3c. Ambiguous daemon store mode (overlayfs without io.containerd.snapshotter.v1) -> refused on inspect
    const ambState = await unmappedH.readState();
    ambState.containers = [];
    ambState.mutateCreatedEnv = null;
    ambState.mutateCreatedImageManifestDescriptor = undefined;
    ambState.driverStatus = [];
    await unmappedH.writeState(ambState);
    await assert.rejects(
      mutCtrl.inspect(AbortSignal.timeout(30_000)),
      /docker_store_mode_ambiguous/,
    );
  } finally {
    await mutCtrl.dispose();
  }
});
