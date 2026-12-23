/** Offline fresh paired Web2 release builder, reproducibility comparator,
 * deterministic GNU tar archiver, and verified Web2 OCI launch recipe runner.
 * Orchestrates two fresh serial local-installation builds under web2-first-song/1,
 * verifies normalized build-inputs, on-disk release bytes/modes, lockfiles, and
 * identical raw tar SHA-256 bytes, and renders/verifies the pinned Web2 Dockerfile. */
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, constants } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { promisify } from "node:util";
import {
  canonical,
  CommunityError,
  exact,
  insist,
  object,
} from "../../packages/community/common.ts";
import {
  buildLocalInstallationCandidate,
  type CandidateBuildOptions,
} from "../../harness/linux-full-target/build-local-installation.ts";
import {
  hash,
  privateDirectory,
  privateFile,
  safeId,
  syncDirectory,
} from "./backend-state.ts";
import { completeImageRecipe } from "./complete-image-recipe.ts";
import {
  classifyDockerStoreMode,
  DOCKER_STORE_CLASSIC,
  DOCKER_STORE_CONTAINERD,
  type DockerStoreMode,
} from "./docker-image-identity.ts";
import { canonicalDigest, readPrivateJSON } from "./installed-records.ts";
import { installedExecutionPaths } from "./installed-release.ts";

const execFileAsync = promisify(execFile);

export const PINNED_WEB2_IMAGE_BASE =
  "docker.io/library/node:24.18.1-bookworm-slim@sha256:a09aabc645e86e81e23dab78e0c0f2eaa233cab4277c7188232181a1a8bd5d39";

const PINNED_TAR_BINARY = "/usr/bin/tar";
const PINNED_DOCKER_BINARY = "/usr/bin/docker";
const CLASSIC_EXPORT_GUIDANCE =
  "Nothing was built. Build on a Docker daemon with the classic image store, " +
  "where docker info shows Driver overlay2 and no driver-type row. Then export " +
  "with docker image save and the imageId from the build manifest. " +
  "On a containerd engine, oci.classicExport external instead requires a separate " +
  "classic export to qualify before packing. " +
  "See the image store section of deploy/linux/README-web2-release-build.md.";
/** Fixed operator guidance, keyed by refusal code. Never add runtime values. */
export const WEB2_RELEASE_BUILD_GUIDANCE: Readonly<Record<string, string>> = {
  web2_release_build_oci_store_unsupported: CLASSIC_EXPORT_GUIDANCE,
  web2_release_build_oci_store_unrecognized: CLASSIC_EXPORT_GUIDANCE,
};
const SANITIZED_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin",
  TZ: "UTC",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
};
const CA_SMOKE_SCRIPT = [
  "const fs=require('node:fs');",
  "fs.accessSync('/etc/ssl',fs.constants.X_OK);",
  "fs.accessSync('/etc/ssl/certs',fs.constants.X_OK);",
  "fs.readFileSync('/etc/ssl/certs/ca-certificates.crt');",
].join("");

export const RELEASE_BUILD_MANIFEST = "release-build-manifest.json";
/** Written instead of the manifest while a classic export is outstanding. */
export const CLASSIC_EXPORT_RECORD = "classic-export-required.json";

export type Web2OciQualification =
  | "UNRUN"
  | "CLASSIC_EXPORT_REQUIRED"
  | "OCI_BUILD_AND_CA_SMOKE_PASSED";

/** What ties a later classic export to the image that was built and tested. */
export interface BuildOnlyImage {
  /** An OCI index or manifest digest. Never an image ID for a shipment. */
  digest: string;
  rootFsLayers: string[];
  /** Digest of the whole image config object, without settings at their default. */
  runtimeDigest: string;
  platform: ImagePlatform;
}

export interface ImagePlatform {
  os: string;
  architecture: string;
  variant: string;
  "os.version": string;
  "os.features": string[];
}

export interface Web2ReleaseBuildConfiguration {
  schema: "pirate.linux-web2-release-build/1";
  build: Omit<CandidateBuildOptions, "profile" | "outputDirectory" | "operationId">;
  pairedOutputs: {
    primaryOutputDirectory: string;
    pairedOutputDirectory: string;
    primaryOperationId: string;
    pairedOperationId: string;
  };
  oci: {
    imageBase: string;
    uid: number;
    gid: number;
    installedReleasePath: string;
    planDirectory: string;
    mode: "recipe-only" | "build-and-smoke";
    imageTag?: string;
    /** Only for build-and-smoke on a containerd engine. */
    classicExport?: "external";
  };
  outputs: {
    outputDirectory: string;
  };
}

export type Web2CommandRunner = (
  executable: string,
  argv: readonly string[],
  options: { env: Record<string, string>; timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface Web2ReleaseBuildManifest {
  schema: "pirate.linux-web2-release-build-manifest/1";
  profile: "web2-first-song/1";
  sourceHead: string;
  sourceTree: string;
  artifactDigest: string;
  sourceDigest: string;
  fileModesDigest: string;
  migrationPlanSha256: string;
  lockfiles: {
    root: string;
    web: string;
    communityWizard: string;
  };
  reproducibleBuild: {
    primaryOperationId: string;
    pairedOperationId: string;
    primaryRawInventorySha256: string;
    pairedRawInventorySha256: string;
    rawInventorySha256Identical: boolean;
    normalizedBuildInputsIdentical: true;
    normalizedBuildInputsDigest: string;
    archiveBytesIdentical: true;
    primaryArchiveSha256: string;
    pairedArchiveSha256: string;
    fileCount: number;
  };
  oci: {
    mode: "recipe-only" | "build-and-smoke";
    imageBase: string;
    uid: number;
    gid: number;
    installedReleasePath: string;
    planDirectory: string;
    dockerfileSha256: string;
    executed: boolean;
    qualification: Web2OciQualification;
    imageId: string | null;
    caSmokePassed: boolean;
    classicExport?: {
      source: "external";
      imageSha256: string;
      buildOnlyImageDigest: string;
    };
  };
}

export interface Web2ClassicExportRecord {
  schema: "pirate.linux-web2-classic-export-required/1";
  buildOnlyImage: BuildOnlyImage;
  manifest: Web2ReleaseBuildManifest;
}

export interface Web2ReleaseBuildOutcome {
  schema: "pirate.linux-web2-release-build-summary/1";
  profile: "web2-first-song/1";
  sourceHead: string;
  sourceTree: string;
  artifactDigest: string;
  sourceDigest: string;
  fileModesDigest: string;
  reproducibleBuild: {
    rawInventorySha256Identical: boolean;
    normalizedBuildInputsIdentical: true;
    archiveBytesIdentical: true;
    archiveSha256: string;
  };
  oci: {
    mode: "recipe-only" | "build-and-smoke";
    executed: boolean;
    qualification: Web2OciQualification;
    imageId: string | null;
    caSmokePassed: boolean;
    buildOnlyImageDigest?: string;
  };
  outputPaths: {
    manifestFile: string;
    dockerfilePath: string;
    primaryArchiveFile: string;
    pairedArchiveFile: string;
  };
}

interface BuildInputsDoc {
  sourceHead: string;
  sourceTree: string;
  profile?: string;
  backendModules: Array<{ source: string; output: string; sha256: string }>;
  toolchainModules: Array<{
    source: string;
    output: string;
    sha256: string;
    executable?: boolean;
  }>;
  wizardFiles: Array<{ source: string; path: string; sha256: string }>;
  listenerFiles?: Array<{ source: string; path: string; sha256: string }>;
  nativeModules: Array<{ source: string; output: string; sha256: string }>;
  node: { path: string; sha256: string };
  native: { path: string; sha256: string };
  schema: { path: string; sha256: string };
  migrations: Array<{ name: string; sha256: string }>;
  web2Schema?: Array<{ name: string; sha256: string }>;
  actorModules: Array<{ source: string; output: string }>;
  licenses: Array<{ path: string; output: string; sha256: string }>;
}

interface BuiltArtifactsDoc {
  releaseSchema: string;
  files: Record<string, string>;
  sourceHashes: Record<string, string>;
  execution: {
    node: string;
    nodeSha256: string;
    nodeVersion: string;
    loader: string;
    tsxVersion: string;
    backend: string;
  };
  output: string;
  inventorySha256: string;
  dockerExecuted: boolean;
  qualification: string;
}

function assertNormalizedAbsolutePath(value: unknown, code: string): string {
  insist(
    typeof value === "string" &&
      isAbsolute(value) &&
      normalize(value) === value &&
      value !== "/",
    code,
    400,
  );
  return value;
}

function assertDisjointDirectories(a: string, b: string, code: string) {
  insist(a !== b, code, 400);
  const relAB = relative(a, b);
  const relBA = relative(b, a);
  insist(
    (relAB === ".." || relAB.startsWith("../") || isAbsolute(relAB)) &&
      (relBA === ".." || relBA.startsWith("../") || isAbsolute(relBA)),
    code,
    400,
  );
}

function screenNoSecrets(value: unknown, code: string) {
  const text = JSON.stringify(value);
  insist(
    !/fixtureIssuerKey|issuerPrivateKey|privateKey|\bsessionCookie\b|sessionSecret|sessionToken|pirate_session/i.test(
      text,
    ),
    code,
    400,
  );
}

async function digestFile(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    h.update(chunk as Uint8Array);
  }
  return h.digest("hex");
}

async function readPrivateBytes(path: string, maxBytes = 16 * 1024 ** 2): Promise<Buffer> {
  const file = await privateFile(path, maxBytes);
  try {
    const a = await file.stat({ bigint: true });
    const bytes = await file.readFile();
    const b = await file.stat({ bigint: true });
    insist(
      a.dev === b.dev &&
        a.ino === b.ino &&
        a.size === b.size &&
        a.mtimeNs === b.mtimeNs &&
        a.ctimeNs === b.ctimeNs,
      "web2_release_build_input_changed",
      409,
    );
    return bytes;
  } finally {
    await file.close();
  }
}

async function makeTreeWritableForRm(root: string) {
  async function walk(p: string) {
    const st = await lstat(p).catch(() => null);
    if (!st) return;
    if (st.isDirectory()) {
      await chmod(p, 0o700).catch(() => {});
      for (const name of await readdir(p).catch(() => [])) {
        await walk(join(p, name));
      }
    } else if (st.isFile()) {
      await chmod(p, 0o600).catch(() => {});
    }
  }
  await walk(root);
}

async function hashSourceLockfiles(sourceRoot: string): Promise<{
  root: string;
  web: string;
  communityWizard: string;
}> {
  const hashRegular = async (rel: string) => {
    const p = join(sourceRoot, rel);
    insist(
      (await realpath(p)) === p,
      "web2_release_build_lockfile_invalid",
      409,
    );
    const st = await lstat(p);
    insist(
      st.isFile() && !st.isSymbolicLink() && st.nlink === 1,
      "web2_release_build_lockfile_invalid",
      409,
    );
    return digestFile(p);
  };
  return {
    root: await hashRegular("package-lock.json"),
    web: await hashRegular("apps/web/package-lock.json"),
    communityWizard: await hashRegular("apps/community-wizard/package-lock.json"),
  };
}

function normalizeBuildInputs(doc: BuildInputsDoc): Record<string, unknown> {
  // Normalize ONLY actual per-build absolute path fields from build-local-installation.ts:238-255.
  // actorModules.source is repo-relative and significant, so keep it intact.
  return {
    sourceHead: doc.sourceHead,
    sourceTree: doc.sourceTree,
    profile: doc.profile ?? null,
    backendModules: doc.backendModules
      .map((m) => ({ output: m.output, sha256: m.sha256 }))
      .sort((a, b) => a.output.localeCompare(b.output)),
    toolchainModules: doc.toolchainModules
      .map((m) => ({
        output: m.output,
        sha256: m.sha256,
        executable: Boolean(m.executable),
      }))
      .sort((a, b) => a.output.localeCompare(b.output)),
    wizardFiles: doc.wizardFiles
      .map((w) => ({ path: w.path, sha256: w.sha256 }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    // Absent, not empty, so a release without the page keeps its digest.
    ...(doc.listenerFiles
      ? {
          listenerFiles: doc.listenerFiles
            .map((l) => ({ path: l.path, sha256: l.sha256 }))
            .sort((a, b) => a.path.localeCompare(b.path)),
        }
      : {}),
    nativeModules: doc.nativeModules
      .map((n) => ({ output: n.output, sha256: n.sha256 }))
      .sort((a, b) => a.output.localeCompare(b.output)),
    nodeSha256: doc.node.sha256,
    nativeSha256: doc.native.sha256,
    schemaSha256: doc.schema.sha256,
    migrations: doc.migrations.map((m) => ({ name: m.name, sha256: m.sha256 })),
    web2Schema: (doc.web2Schema ?? []).map((w) => ({
      name: w.name,
      sha256: w.sha256,
    })),
    actorModules: doc.actorModules
      .map((a) => ({ source: a.source, output: a.output }))
      .sort((a, b) => a.output.localeCompare(b.output)),
    licenses: doc.licenses
      .map((l) => ({ output: l.output, sha256: l.sha256 }))
      .sort((a, b) => a.output.localeCompare(b.output)),
  };
}

/** Walk an on-disk release tree without following symlinks, refusing hardlinks
 * (nlink !== 1), enforcing exact release-tree-modes.ts permissions (0400
 * source/backend.ts, 0555 dirs and executables including toolchain/node and
 * workerd, 0444 other files including toolchain/ca-certificates.crt, never
 * writable), and hashing every file's actual bytes. */
async function inspectReleaseTreeOnDisk(releaseDir: string): Promise<{
  files: Record<string, string>;
  fileModes: Record<string, string>;
}> {
  const canonicalRoot = await realpath(releaseDir);
  insist(canonicalRoot === releaseDir, "web2_release_build_symlink_refused", 409);

  const files: Record<string, string> = Object.create(null);
  const fileModes: Record<string, string> = Object.create(null);

  async function walk(dir: string, prefix: string) {
    const dirStat = await lstat(dir);
    insist(
      dirStat.isDirectory() && !dirStat.isSymbolicLink(),
      "web2_release_build_symlink_refused",
      409,
    );
    insist(
      !(dirStat.mode & 0o7000) &&
        !(dirStat.mode & 0o222) &&
        (dirStat.mode & 0o777) === 0o555,
      "web2_release_build_mode_invalid",
      409,
    );
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const row of entries) {
      insist(!row.isSymbolicLink(), "web2_release_build_symlink_refused", 409);
      const child = join(dir, row.name);
      const rel = prefix ? `${prefix}/${row.name}` : row.name;
      if (row.isDirectory()) {
        await walk(child, rel);
      } else {
        insist(row.isFile(), "web2_release_build_non_regular_entry", 409);
        const st = await lstat(child);
        insist(
          st.isFile() && !st.isSymbolicLink(),
          "web2_release_build_symlink_refused",
          409,
        );
        insist(st.nlink === 1, "web2_release_build_hardlink_refused", 409);
        insist(
          !(st.mode & 0o7000) && !(st.mode & 0o222),
          "web2_release_build_mode_invalid",
          409,
        );
        const expectedMode =
          (st.mode & 0o111) !== 0
            ? 0o555
            : rel === "source/backend.ts"
              ? 0o400
              : 0o444;
        insist(
          (st.mode & 0o777) === expectedMode,
          "web2_release_build_mode_invalid",
          409,
        );
        files[rel] = await digestFile(child);
        fileModes[rel] = (st.mode & 0o7777).toString(8).padStart(4, "0");
      }
    }
  }

  await walk(releaseDir, "");
  insist(
    fileModes["source/backend.ts"] === "0400" &&
      fileModes["toolchain/node"] === "0555" &&
      fileModes["workerd"] === "0555" &&
      fileModes["toolchain/ca-certificates.crt"] === "0444" &&
      typeof files["full-launch.mjs"] === "string",
    "web2_release_build_mode_invalid",
    409,
  );
  return { files, fileModes };
}

/** Stream a deterministic GNU tar archive directly into an exclusive 0600 temp
 * file descriptor (-cf -), fsync, link(tmp, final) with no overwrite, unlink
 * temp, and sync parent directory. */
async function createDeterministicTarArchive(
  buildOutputDir: string,
  outDir: string,
  archiveFilename: string,
): Promise<{ path: string; sha256: string }> {
  const finalPath = join(outDir, archiveFilename);
  const tmpPath = join(
    outDir,
    `.${archiveFilename}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const handle = await open(
    tmpPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  let linked = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        PINNED_TAR_BINARY,
        [
          "--format=gnu",
          "--sort=name",
          "--owner=0",
          "--group=0",
          "--numeric-owner",
          "--mtime=UTC 1970-01-01",
          "--preserve-permissions",
          "-cf",
          "-",
          "-C",
          buildOutputDir,
          "release",
        ],
        {
          env: SANITIZED_ENV,
          stdio: ["ignore", handle.fd, "ignore"],
        },
      );
      child.on("error", () =>
        reject(new CommunityError("web2_release_build_tar_spawn_failed", 409)),
      );
      child.on("close", (code, signal) => {
        if (code === 0) resolve();
        else if (signal !== null)
          reject(new CommunityError("web2_release_build_tar_signaled", 409));
        else reject(new CommunityError("web2_release_build_tar_failed", 409));
      });
    });
    await handle.sync();
    await handle.close();
    await link(tmpPath, finalPath);
    linked = true;
    await unlink(tmpPath);
    await syncDirectory(outDir);
    return { path: finalPath, sha256: await digestFile(finalPath) };
  } catch (error) {
    await handle.close().catch(() => {});
    if (!linked) await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/** Render and verify the Web2 OCI Dockerfile from completeImageRecipe against
 * the exact backend-pins.json product digest. */
export function renderWeb2ImageRecipe(input: {
  imageBase: string;
  uid: number;
  gid: number;
  installedReleasePath: string;
  planDirectory: string;
}): string {
  insist(
    input.uid === 1000 && input.gid === 1000,
    "web2_release_build_oci_user_invalid",
    400,
  );
  assertNormalizedAbsolutePath(
    input.installedReleasePath,
    "web2_release_build_release_path_invalid",
  );
  insist(
    !input.installedReleasePath.endsWith("/") &&
      /^\/[A-Za-z0-9_/-]+$/.test(input.installedReleasePath) &&
      !input.installedReleasePath.split("/").includes(".."),
    "web2_release_build_release_path_invalid",
    400,
  );
  assertNormalizedAbsolutePath(
    input.planDirectory,
    "web2_release_build_plan_directory_invalid",
  );
  insist(
    !input.planDirectory.endsWith("/") &&
      /^\/[A-Za-z0-9_/-]+$/.test(input.planDirectory) &&
      !input.planDirectory.split("/").includes(".."),
    "web2_release_build_plan_directory_invalid",
    400,
  );

  const baseRecipe = completeImageRecipe({
    imageBase: input.imageBase,
    uid: input.uid,
    gid: input.gid,
    installedReleasePath: input.installedReleasePath,
  });
  insist(
    input.imageBase === PINNED_WEB2_IMAGE_BASE,
    "web2_release_build_unpinned_image_base",
    400,
  );

  const path = input.installedReleasePath;
  const expectedLines = [
    `FROM ${PINNED_WEB2_IMAGE_BASE}`,
    "COPY --chmod=0644 release/toolchain/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt",
    "RUN mkdir -p /etc/ssl/certs && chmod 0755 /etc/ssl /etc/ssl/certs",
    `COPY --chown=1000:1000 release/ ${path}/`,
    `RUN chmod -R a-w ${path}`,
    "USER 1000:1000",
    'ENV NODE_PATH="" NODE_OPTIONS=""',
    `ENTRYPOINT ${JSON.stringify([
      `${path}/toolchain/node`,
      "--import",
      `${path}/toolchain/node_modules/tsx/dist/loader.mjs`,
      `${path}/source/deploy/linux/local-install-main.ts`,
    ])}`,
  ];
  insist(
    baseRecipe === expectedLines.join("\n") + "\n",
    "web2_release_build_base_recipe_shape_changed",
    409,
  );

  const web2Lines = [
    ...expectedLines.slice(0, -1),
    `ENTRYPOINT ${JSON.stringify([`${path}/toolchain/node`])}`,
    `CMD ${JSON.stringify([
      `${path}/full-launch.mjs`,
      `${input.planDirectory}/web2-launch.json`,
    ])}`,
  ];
  return web2Lines.join("\n") + "\n";
}

const defaultCommandRunner: Web2CommandRunner = async (
  executable,
  argv,
  options,
) => {
  const res = await execFileAsync(executable, [...argv], {
    env: options.env,
    timeout: options.timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout: res.stdout, stderr: res.stderr };
};

type OciCommandPhase =
  | "store_check"
  | "context_tar"
  | "build"
  | "inspect"
  | "smoke_create"
  | "smoke_start";

type OciCommandFailureCause =
  | "timeout"
  | "output_limit"
  | "signaled"
  | "spawn_failed"
  | "exit_failed"
  | "failed";

function classifyOciCommandFailure(error: unknown): OciCommandFailureCause {
  if (error !== null && typeof error === "object") {
    const err = error as {
      code?: unknown;
      killed?: unknown;
      signal?: unknown;
      name?: unknown;
    };
    if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return "output_limit";
    }
    if (
      err.code === "ETIMEDOUT" ||
      err.name === "TimeoutError" ||
      err.killed === true
    ) {
      return "timeout";
    }
    if (typeof err.code === "string" && err.code.length > 0) {
      return "spawn_failed";
    }
    if (typeof err.signal === "string" && err.signal.length > 0) {
      return "signaled";
    }
    if (typeof err.code === "number" && err.code !== 0) {
      return "exit_failed";
    }
  }
  return "failed";
}

async function runClassifiedOciCommand<T>(
  phase: OciCommandPhase,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const cause = classifyOciCommandFailure(error);
    throw new CommunityError(`web2_release_build_oci_${phase}_${cause}`, 409);
  }
}

/** With the containerd store, `docker build` reports a manifest or index digest
 * instead of the config digest. The receiver would refuse that shipment, so
 * refuse here, before the paired builds, unless the configuration selects an
 * external classic export. Read-only. An unknown store is always refused. */
async function requireImageStore(
  commandRunner: Web2CommandRunner,
  externalExport: boolean,
) {
  const info = await runClassifiedOciCommand("store_check", () =>
    commandRunner(PINNED_DOCKER_BINARY, ["info", "--format", "{{json .}}"], {
      env: SANITIZED_ENV,
      timeout: 30_000,
    }),
  );
  let store: DockerStoreMode;
  try {
    store = classifyDockerStoreMode(JSON.parse(info.stdout));
  } catch {
    throw new CommunityError("web2_release_build_oci_store_unrecognized", 409);
  }
  if (externalExport) {
    insist(
      store === DOCKER_STORE_CONTAINERD,
      "web2_release_build_oci_external_export_unneeded",
      409,
    );
    return;
  }
  insist(
    store === DOCKER_STORE_CLASSIC,
    "web2_release_build_oci_store_unsupported",
    409,
  );
}

/** Docker's own container settings with the values that mean "not set". Docker
 * omits these in some places and writes null, "" or {} in others. */
const CONFIG_DEFAULTS: Record<string, string> = {
  ...Object.fromEntries(
    ["User", "WorkingDir", "StopSignal", "Hostname", "Domainname", "Image", "MacAddress"]
      .map((key) => [key, '""']),
  ),
  ...Object.fromEntries(
    [
      "AttachStdin", "AttachStdout", "AttachStderr", "Tty", "OpenStdin", "StdinOnce",
      "NetworkDisabled", "ArgsEscaped",
    ].map((key) => [key, "false"]),
  ),
  ...Object.fromEntries(["Entrypoint", "Cmd", "Env", "Shell", "OnBuild"].map((key) => [key, "[]"])),
  ...Object.fromEntries(["Volumes", "ExposedPorts", "Labels"].map((key) => [key, "{}"])),
  Healthcheck: "null",
  StopTimeout: "null",
};

/** Digest of the whole image config object. Only a known setting at its exact
 * default is left out. Any other key counts, whatever its value. */
export function imageRuntimeDigest(config: unknown): string {
  return canonicalDigest(
    Object.fromEntries(
      Object.entries(object(config)).filter(
        ([key, value]) =>
          !Object.hasOwn(CONFIG_DEFAULTS, key) ||
          (value !== null && JSON.stringify(value) !== CONFIG_DEFAULTS[key]),
      ),
    ),
  );
}

/** Platform under the OCI field names. Absent, null and empty optional fields
 * are the same. Returns undefined if any field is malformed. */
export function imagePlatform(row: Record<string, unknown>): ImagePlatform | undefined {
  const { os, architecture } = row;
  const variant = row.variant ?? "";
  const version = row["os.version"] ?? "";
  const features = row["os.features"] ?? [];
  if (
    typeof os !== "string" || os === "" ||
    typeof architecture !== "string" || architecture === "" ||
    typeof variant !== "string" ||
    typeof version !== "string" ||
    !Array.isArray(features) ||
    !features.every((feature) => typeof feature === "string")
  ) {
    return undefined;
  }
  return { os, architecture, variant, "os.version": version, "os.features": features };
}

function buildOnlyImage(inspected: Record<string, unknown>, digest: string): BuildOnlyImage {
  const code = "web2_release_build_oci_inspect_mismatch";
  const descriptor = inspected.Descriptor as { digest?: unknown } | null | undefined;
  const rootfs = inspected.RootFS as { Type?: unknown; Layers?: unknown } | null | undefined;
  const layers = rootfs?.Layers;
  const platform = imagePlatform({
    os: inspected.Os,
    architecture: inspected.Architecture,
    variant: inspected.Variant,
    "os.version": inspected.OsVersion,
    "os.features": inspected.OsFeatures,
  });
  insist(
    descriptor?.digest === digest &&
      rootfs?.Type === "layers" &&
      Array.isArray(layers) &&
      layers.length > 0 &&
      layers.every((layer) => typeof layer === "string" && /^sha256:[a-f0-9]{64}$/.test(layer)) &&
      platform !== undefined,
    code,
    409,
  );
  return { digest, rootFsLayers: layers, runtimeDigest: imageRuntimeDigest(inspected.Config), platform };
}

async function runOciBuildAndSmoke(input: {
  commandRunner: Web2CommandRunner;
  dockerfilePath: string;
  archivePath: string;
  installedReleasePath: string;
  planDirectory: string;
  uid: number;
  gid: number;
  imageTag: string;
  scratchParentDirectory: string;
  externalExport: boolean;
}): Promise<{ imageId: string; caSmokePassed: true; buildOnly?: BuildOnlyImage }> {
  const contextDir = await mkdtemp(
    join(input.scratchParentDirectory, ".oci-context-"),
  );
  await chmod(contextDir, 0o700);
  const iidFile = join(contextDir, ".image-id");
  let smokeContainer = "";
  try {
    await runClassifiedOciCommand("context_tar", () =>
      execFileAsync(
        PINNED_TAR_BINARY,
        [
          "--no-same-owner",
          "--preserve-permissions",
          "-xf",
          input.archivePath,
          "-C",
          contextDir,
        ],
        { env: SANITIZED_ENV, maxBuffer: 4 * 1024 * 1024 },
      ),
    );
    await copyFile(input.dockerfilePath, join(contextDir, "Dockerfile"));

    await runClassifiedOciCommand("build", () =>
      input.commandRunner(
        PINNED_DOCKER_BINARY,
        [
          "build",
          "--network=none",
          "--tag",
          input.imageTag,
          "--file",
          join(contextDir, "Dockerfile"),
          "--iidfile",
          iidFile,
          contextDir,
        ],
        { env: SANITIZED_ENV, timeout: 600_000 },
      ),
    );

    let imageId: string;
    try {
      imageId = (await readFile(iidFile, "utf8")).trim();
    } catch {
      throw new CommunityError("web2_release_build_oci_image_id_missing", 409);
    }
    insist(
      /^sha256:[a-f0-9]{64}$/.test(imageId),
      "web2_release_build_oci_image_id_invalid",
      409,
    );

    const inspectRes = await runClassifiedOciCommand("inspect", () =>
      input.commandRunner(
        PINNED_DOCKER_BINARY,
        ["image", "inspect", "--format", "{{json .}}", imageId],
        { env: SANITIZED_ENV, timeout: 30_000 },
      ),
    );
    let parsedInspect: unknown;
    try {
      parsedInspect = JSON.parse(inspectRes.stdout.trim());
    } catch {
      throw new CommunityError(
        "web2_release_build_oci_inspect_invalid_json",
        409,
      );
    }
    const inspected = object(parsedInspect);
    const configObj = object(inspected.Config);
    insist(
      inspected.Id === imageId &&
        configObj.User === `${input.uid}:${input.gid}` &&
        canonical(configObj.Entrypoint) ===
          canonical([`${input.installedReleasePath}/toolchain/node`]) &&
        canonical(configObj.Cmd) ===
          canonical([
            `${input.installedReleasePath}/full-launch.mjs`,
            `${input.planDirectory}/web2-launch.json`,
          ]),
      "web2_release_build_oci_inspect_mismatch",
      409,
    );
    const buildOnly = input.externalExport
      ? buildOnlyImage(inspected, imageId)
      : undefined;

    const createRes = await runClassifiedOciCommand("smoke_create", () =>
      input.commandRunner(
        PINNED_DOCKER_BINARY,
        [
          "container",
          "create",
          "--pull=never",
          "--network",
          "none",
          "--read-only",
          "--user",
          `${input.uid}:${input.gid}`,
          "--entrypoint",
          `${input.installedReleasePath}/toolchain/node`,
          imageId,
          "-e",
          CA_SMOKE_SCRIPT,
        ],
        { env: SANITIZED_ENV, timeout: 30_000 },
      ),
    );
    const candidateContainer = createRes.stdout.trim();
    insist(
      /^[0-9a-f]{64}$/.test(candidateContainer),
      "web2_release_build_oci_smoke_container_invalid",
      409,
    );
    smokeContainer = candidateContainer;
    await runClassifiedOciCommand("smoke_start", () =>
      input.commandRunner(
        PINNED_DOCKER_BINARY,
        ["container", "start", "--attach", smokeContainer],
        { env: SANITIZED_ENV, timeout: 30_000 },
      ),
    );
    return { imageId, caSmokePassed: true, buildOnly };
  } finally {
    if (smokeContainer) {
      await input
        .commandRunner(
          PINNED_DOCKER_BINARY,
          ["container", "rm", "--force", smokeContainer],
          { env: SANITIZED_ENV, timeout: 30_000 },
        )
        .catch(() => {});
    }
    await makeTreeWritableForRm(contextDir);
    await rm(contextDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function ensureFreshExclusiveDir(dir: string, code: string) {
  assertNormalizedAbsolutePath(dir, code);
  await privateDirectory(dirname(dir));
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      insist(false, code, 409);
    }
    throw error;
  }
  await chmod(dir, 0o700);
  await privateDirectory(dir);
}

async function assertAbsentDirectory(dir: string, code: string) {
  assertNormalizedAbsolutePath(dir, code);
  await privateDirectory(dirname(dir));
  try {
    await lstat(dir);
    insist(false, code, 409);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Write a private 0600 file atomically without clobbering: exclusive 0600
 * temp + fsync + link(tmp, final) + unlink(tmp) + syncDirectory. */
export async function writeExclusivePrivateFile(
  dir: string,
  filename: string,
  content: Buffer | string,
): Promise<string> {
  const finalPath = join(dir, filename);
  const tmpPath = join(
    dir,
    `.${filename}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const handle = await open(
    tmpPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  let linked = false;
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    await link(tmpPath, finalPath);
    linked = true;
    await unlink(tmpPath);
    await syncDirectory(dir);
    return finalPath;
  } catch (error) {
    await handle.close().catch(() => {});
    if (!linked) await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export async function buildAndVerifyWeb2Release(
  configurationFile: string,
  options?: {
    builder?: typeof buildLocalInstallationCandidate;
    commandRunner?: Web2CommandRunner;
  },
): Promise<Web2ReleaseBuildOutcome> {
  assertNormalizedAbsolutePath(
    configurationFile,
    "web2_release_build_config_path_invalid",
  );
  await privateDirectory(dirname(configurationFile));
  const cfg = await readPrivateJSON<Web2ReleaseBuildConfiguration>(
    configurationFile,
    16 * 1024 ** 2,
  );
  const row = object(cfg);
  exact(row, ["schema", "build", "pairedOutputs", "oci", "outputs"]);
  insist(
    cfg.schema === "pirate.linux-web2-release-build/1",
    "web2_release_build_config_schema_invalid",
    400,
  );
  screenNoSecrets(cfg, "web2_release_build_secret_refused");

  const ociRow = object(cfg.oci);
  exact(ociRow, [
    "imageBase",
    "uid",
    "gid",
    "installedReleasePath",
    "planDirectory",
    "mode",
    ...(Object.hasOwn(ociRow, "imageTag") ? ["imageTag"] : []),
    ...(Object.hasOwn(ociRow, "classicExport") ? ["classicExport"] : []),
  ]);

  insist(
    typeof cfg.build.head === "string" &&
      /^[a-f0-9]{40}$/.test(cfg.build.head) &&
      typeof cfg.build.tree === "string" &&
      /^[a-f0-9]{40}$/.test(cfg.build.tree) &&
      typeof cfg.build.workerdSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(cfg.build.workerdSha256) &&
      typeof cfg.build.schemaSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(cfg.build.schemaSha256),
    "web2_release_build_pins_invalid",
    400,
  );

  const sourceRoot = await realpath(
    assertNormalizedAbsolutePath(
      cfg.build.sourceRoot,
      "web2_release_build_source_root_invalid",
    ),
  );
  insist(sourceRoot === cfg.build.sourceRoot, "web2_release_build_source_root_invalid", 400);

  const primaryOut = assertNormalizedAbsolutePath(
    cfg.pairedOutputs.primaryOutputDirectory,
    "web2_release_build_output_path_invalid",
  );
  const pairedOut = assertNormalizedAbsolutePath(
    cfg.pairedOutputs.pairedOutputDirectory,
    "web2_release_build_output_path_invalid",
  );
  const outDir = assertNormalizedAbsolutePath(
    cfg.outputs.outputDirectory,
    "web2_release_build_output_path_invalid",
  );
  assertDisjointDirectories(
    primaryOut,
    pairedOut,
    "web2_release_build_paired_dirs_not_distinct",
  );
  assertDisjointDirectories(
    primaryOut,
    outDir,
    "web2_release_build_output_dir_overlap",
  );
  assertDisjointDirectories(
    pairedOut,
    outDir,
    "web2_release_build_output_dir_overlap",
  );
  assertDisjointDirectories(
    primaryOut,
    sourceRoot,
    "web2_release_build_output_dir_overlap",
  );
  assertDisjointDirectories(
    pairedOut,
    sourceRoot,
    "web2_release_build_output_dir_overlap",
  );
  assertDisjointDirectories(
    outDir,
    sourceRoot,
    "web2_release_build_output_dir_overlap",
  );

  insist(
    typeof cfg.pairedOutputs.primaryOperationId === "string" &&
      safeId(cfg.pairedOutputs.primaryOperationId) &&
      typeof cfg.pairedOutputs.pairedOperationId === "string" &&
      safeId(cfg.pairedOutputs.pairedOperationId) &&
      cfg.pairedOutputs.primaryOperationId !== cfg.pairedOutputs.pairedOperationId,
    "web2_release_build_operation_ids_invalid",
    400,
  );
  insist(
    cfg.oci.mode === "recipe-only" || cfg.oci.mode === "build-and-smoke",
    "web2_release_build_oci_mode_invalid",
    400,
  );
  const externalExport = Object.hasOwn(ociRow, "classicExport");
  insist(
    !externalExport ||
      (cfg.oci.classicExport === "external" && cfg.oci.mode === "build-and-smoke"),
    "web2_release_build_oci_classic_export_invalid",
    400,
  );
  if (cfg.oci.mode === "build-and-smoke") {
    insist(
      typeof cfg.oci.imageTag === "string" &&
        /^[a-z0-9][a-z0-9._/:@-]{1,127}$/.test(cfg.oci.imageTag),
      "web2_release_build_oci_tag_invalid",
      400,
    );
  }

  // Validate recipe and candidate backend-pins.json product imageBase pin early.
  const dockerfileContent = renderWeb2ImageRecipe({
    imageBase: cfg.oci.imageBase,
    uid: cfg.oci.uid,
    gid: cfg.oci.gid,
    installedReleasePath: cfg.oci.installedReleasePath,
    planDirectory: cfg.oci.planDirectory,
  });
  const candidatePinsPath = join(sourceRoot, "deploy/linux/backend-pins.json");
  insist(
    (await realpath(candidatePinsPath)) === candidatePinsPath,
    "web2_release_build_backend_pins_invalid",
    409,
  );
  const candidatePinsStat = await lstat(candidatePinsPath);
  insist(
    candidatePinsStat.isFile() && !candidatePinsStat.isSymbolicLink(),
    "web2_release_build_backend_pins_invalid",
    409,
  );
  const candidatePins = object(
    JSON.parse(await readFile(candidatePinsPath, "utf8")),
  );
  insist(
    candidatePins.imageBase === PINNED_WEB2_IMAGE_BASE &&
      cfg.oci.imageBase === PINNED_WEB2_IMAGE_BASE,
    "web2_release_build_image_base_pin_mismatch",
    409,
  );

  await assertAbsentDirectory(
    primaryOut,
    "web2_release_build_primary_dir_exists",
  );
  await assertAbsentDirectory(
    pairedOut,
    "web2_release_build_paired_dir_exists",
  );
  const commandRunner = options?.commandRunner ?? defaultCommandRunner;
  if (cfg.oci.mode === "build-and-smoke") {
    await requireImageStore(commandRunner, externalExport);
  }
  await ensureFreshExclusiveDir(
    outDir,
    "web2_release_build_output_directory_exists",
  );

  const lockBefore = await hashSourceLockfiles(sourceRoot);
  const builder = options?.builder ?? buildLocalInstallationCandidate;

  // Run two fresh builds serially in distinct output directories with distinct operation IDs.
  await builder({
    ...cfg.build,
    profile: "web2-first-song/1",
    outputDirectory: primaryOut,
    operationId: cfg.pairedOutputs.primaryOperationId,
  });
  const lockBetween = await hashSourceLockfiles(sourceRoot);
  insist(
    canonical(lockBefore) === canonical(lockBetween),
    "web2_release_build_lockfile_changed",
    409,
  );

  await builder({
    ...cfg.build,
    profile: "web2-first-song/1",
    outputDirectory: pairedOut,
    operationId: cfg.pairedOutputs.pairedOperationId,
  });
  const lockAfter = await hashSourceLockfiles(sourceRoot);
  insist(
    canonical(lockBefore) === canonical(lockAfter),
    "web2_release_build_lockfile_changed",
    409,
  );

  const verifyOneBuild = async (buildDir: string) => {
    const rawInputsBytes = await readPrivateBytes(join(buildDir, "build-inputs.json"));
    const rawInventorySha256 = hash(rawInputsBytes);
    const buildInputs = JSON.parse(rawInputsBytes.toString("utf8")) as BuildInputsDoc;
    const builtArtifacts = await readPrivateJSON<BuiltArtifactsDoc>(
      join(buildDir, "built-artifacts.json"),
      16 * 1024 ** 2,
    );
    insist(
      builtArtifacts.inventorySha256 === rawInventorySha256,
      "web2_release_build_inventory_digest_mismatch",
      409,
    );
    insist(
      buildInputs.profile === "web2-first-song/1" &&
        buildInputs.sourceHead === cfg.build.head &&
        buildInputs.sourceTree === cfg.build.tree &&
        builtArtifacts.releaseSchema === "pirate.complete-linux-web2-release/1" &&
        builtArtifacts.dockerExecuted === false &&
        builtArtifacts.qualification === "UNRUN",
      "web2_release_build_identity_mismatch",
      409,
    );
    const releaseDir = join(buildDir, "release");
    insist(
      builtArtifacts.output === releaseDir,
      "web2_release_build_output_dir_mismatch",
      409,
    );
    const onDisk = await inspectReleaseTreeOnDisk(releaseDir);
    insist(
      canonicalDigest(onDisk.files) === canonicalDigest(builtArtifacts.files),
      "web2_release_build_disk_inventory_mismatch",
      409,
    );
    const exec = builtArtifacts.execution;
    insist(
      exec?.node === "toolchain/node" &&
        exec.nodeVersion === "v24.18.1" &&
        exec.loader === "toolchain/node_modules/tsx/dist/loader.mjs" &&
        exec.tsxVersion === "4.20.6" &&
        exec.backend === "source/backend.ts" &&
        exec.nodeSha256 === onDisk.files["toolchain/node"],
      "web2_release_build_execution_pins_invalid",
      409,
    );
    installedExecutionPaths({
      schema: "pirate.linux-web2-bootstrap-release/1",
      sourceHead: cfg.build.head,
      sourceTree: cfg.build.tree,
      root: releaseDir,
      sourceRoot: join(releaseDir, "source"),
      execution: {
        node: "toolchain/node",
        nodeSha256: exec.nodeSha256,
        nodeVersion: "v24.18.1",
        loader: "toolchain/node_modules/tsx/dist/loader.mjs",
        tsxVersion: "4.20.6",
        backend: "source/backend.ts",
      },
      files: onDisk.files,
      sourceHashes: builtArtifacts.sourceHashes,
      artifactDigest: "0x" + canonicalDigest(onDisk.files),
      sourceDigest: "0x" + canonicalDigest(builtArtifacts.sourceHashes),
      imageId: "sha256:" + "0".repeat(64),
    });
    insist(
      Object.hasOwn(
        builtArtifacts.sourceHashes,
        "services/community-application.ts",
      ) &&
        Object.hasOwn(builtArtifacts.sourceHashes, "services/linux-community.ts"),
      "web2_release_build_owning_application_source_missing",
      409,
    );

    // Bidirectional sourceHashes <-> onDisk source/ verification (excluding node_modules).
    for (const [path, sha] of Object.entries(builtArtifacts.sourceHashes)) {
      insist(
        !path.startsWith("/") &&
          path.split("/").every((s) => s.length > 0 && s !== "." && s !== "..") &&
          onDisk.files["source/" + path] === sha,
        "web2_release_build_source_hashes_mismatch",
        409,
      );
    }
    for (const [path, sha] of Object.entries(onDisk.files)) {
      if (path.startsWith("source/") && !path.split("/").includes("node_modules")) {
        insist(
          builtArtifacts.sourceHashes[path.slice(7)] === sha,
          "web2_release_build_source_hashes_mismatch",
          409,
        );
      }
    }

    // Verify build-inputs output digests and workerd/schema pins against actual on-disk bytes.
    for (const m of buildInputs.backendModules) {
      insist(
        m.output.startsWith("source/") && onDisk.files[m.output] === m.sha256,
        "web2_release_build_inventory_disk_mismatch",
        409,
      );
    }
    for (const m of buildInputs.toolchainModules) {
      insist(
        m.output.startsWith("toolchain/node_modules/") &&
          onDisk.files[m.output] === m.sha256 &&
          (!m.executable || onDisk.fileModes[m.output] === "0555"),
        "web2_release_build_inventory_disk_mismatch",
        409,
      );
    }
    for (const m of [...buildInputs.nativeModules, ...buildInputs.licenses]) {
      insist(
        onDisk.files[m.output] === m.sha256,
        "web2_release_build_inventory_disk_mismatch",
        409,
      );
    }
    for (const w of buildInputs.wizardFiles) {
      insist(
        onDisk.files["wizard/" + w.path] === w.sha256,
        "web2_release_build_inventory_disk_mismatch",
        409,
      );
    }
    for (const l of buildInputs.listenerFiles ?? []) {
      insist(
        onDisk.files["listener/" + l.path] === l.sha256,
        "web2_release_build_inventory_disk_mismatch",
        409,
      );
    }
    insist(
      onDisk.files["toolchain/node"] === buildInputs.node.sha256 &&
        onDisk.files["workerd"] === buildInputs.native.sha256 &&
        onDisk.files["workerd"] === cfg.build.workerdSha256 &&
        onDisk.files["workerd.capnp"] === buildInputs.schema.sha256 &&
        onDisk.files["workerd.capnp"] === cfg.build.schemaSha256,
      "web2_release_build_inventory_disk_mismatch",
      409,
    );
    insist(
      onDisk.files["source/package-lock.json"] === lockBefore.root,
      "web2_release_build_lockfile_changed",
      409,
    );

    return {
      rawInventorySha256,
      normalizedBuildInputsDigest: canonicalDigest(
        normalizeBuildInputs(buildInputs),
      ),
      builtArtifacts,
      onDisk,
    };
  };

  const primary = await verifyOneBuild(primaryOut);
  const paired = await verifyOneBuild(pairedOut);

  insist(
    primary.normalizedBuildInputsDigest === paired.normalizedBuildInputsDigest &&
      canonicalDigest(primary.onDisk.files) ===
        canonicalDigest(paired.onDisk.files) &&
      canonicalDigest(primary.onDisk.fileModes) ===
        canonicalDigest(paired.onDisk.fileModes) &&
      canonicalDigest(primary.builtArtifacts.sourceHashes) ===
        canonicalDigest(paired.builtArtifacts.sourceHashes) &&
      canonicalDigest(primary.builtArtifacts.execution) ===
        canonicalDigest(paired.builtArtifacts.execution),
    "web2_release_build_paired_drift",
    409,
  );

  const primaryArchive = await createDeterministicTarArchive(
    primaryOut,
    outDir,
    "release-primary.tar",
  );
  const pairedArchive = await createDeterministicTarArchive(
    pairedOut,
    outDir,
    "release-paired.tar",
  );
  insist(
    primaryArchive.sha256 === pairedArchive.sha256,
    "web2_release_build_archive_bytes_drift",
    409,
  );

  const dockerfilePath = await writeExclusivePrivateFile(
    outDir,
    "Dockerfile",
    dockerfileContent,
  );
  const dockerfileSha256 = hash(Buffer.from(dockerfileContent, "utf8"));

  let ociExecuted = false;
  let ociImageId: string | null = null;
  let ociCaSmokePassed = false;
  let ociBuildOnly: BuildOnlyImage | undefined;
  let ociQualification: Web2OciQualification = "UNRUN";

  if (cfg.oci.mode === "build-and-smoke") {
    const ociResult = await runOciBuildAndSmoke({
      commandRunner,
      dockerfilePath,
      archivePath: primaryArchive.path,
      installedReleasePath: cfg.oci.installedReleasePath,
      planDirectory: cfg.oci.planDirectory,
      uid: cfg.oci.uid,
      gid: cfg.oci.gid,
      imageTag: cfg.oci.imageTag!,
      scratchParentDirectory: outDir,
      externalExport,
    });
    ociExecuted = true;
    ociBuildOnly = ociResult.buildOnly;
    ociImageId = ociBuildOnly ? null : ociResult.imageId;
    ociCaSmokePassed = ociResult.caSmokePassed;
    ociQualification = ociBuildOnly
      ? "CLASSIC_EXPORT_REQUIRED"
      : "OCI_BUILD_AND_CA_SMOKE_PASSED";
  }

  const artifactDigest = "0x" + canonicalDigest(primary.onDisk.files);
  const sourceDigest = "0x" + canonicalDigest(primary.builtArtifacts.sourceHashes);
  const fileModesDigest = canonicalDigest(primary.onDisk.fileModes);
  const migrationPlanSha256 = primary.onDisk.files["migration-plan.json"];
  insist(
    typeof migrationPlanSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(migrationPlanSha256),
    "web2_release_build_migration_plan_missing",
    409,
  );

  const manifest: Web2ReleaseBuildManifest = {
    schema: "pirate.linux-web2-release-build-manifest/1",
    profile: "web2-first-song/1",
    sourceHead: cfg.build.head,
    sourceTree: cfg.build.tree,
    artifactDigest,
    sourceDigest,
    fileModesDigest,
    migrationPlanSha256,
    lockfiles: lockBefore,
    reproducibleBuild: {
      primaryOperationId: cfg.pairedOutputs.primaryOperationId,
      pairedOperationId: cfg.pairedOutputs.pairedOperationId,
      primaryRawInventorySha256: primary.rawInventorySha256,
      pairedRawInventorySha256: paired.rawInventorySha256,
      rawInventorySha256Identical:
        primary.rawInventorySha256 === paired.rawInventorySha256,
      normalizedBuildInputsIdentical: true,
      normalizedBuildInputsDigest: primary.normalizedBuildInputsDigest,
      archiveBytesIdentical: true,
      primaryArchiveSha256: primaryArchive.sha256,
      pairedArchiveSha256: pairedArchive.sha256,
      fileCount: Object.keys(primary.onDisk.files).length,
    },
    oci: {
      mode: cfg.oci.mode,
      imageBase: cfg.oci.imageBase,
      uid: cfg.oci.uid,
      gid: cfg.oci.gid,
      installedReleasePath: cfg.oci.installedReleasePath,
      planDirectory: cfg.oci.planDirectory,
      dockerfileSha256,
      executed: ociExecuted,
      qualification: ociQualification,
      imageId: ociImageId,
      caSmokePassed: ociCaSmokePassed,
    },
  };
  screenNoSecrets(manifest, "web2_release_build_secret_refused");
  const record: Web2ClassicExportRecord | undefined = ociBuildOnly && {
    schema: "pirate.linux-web2-classic-export-required/1",
    buildOnlyImage: ociBuildOnly,
    manifest,
  };
  const manifestFile = await writeExclusivePrivateFile(
    outDir,
    record ? CLASSIC_EXPORT_RECORD : RELEASE_BUILD_MANIFEST,
    JSON.stringify(record ?? manifest, null, 2) + "\n",
  );

  return {
    schema: "pirate.linux-web2-release-build-summary/1",
    profile: "web2-first-song/1",
    sourceHead: cfg.build.head,
    sourceTree: cfg.build.tree,
    artifactDigest,
    sourceDigest,
    fileModesDigest,
    reproducibleBuild: {
      rawInventorySha256Identical:
        primary.rawInventorySha256 === paired.rawInventorySha256,
      normalizedBuildInputsIdentical: true,
      archiveBytesIdentical: true,
      archiveSha256: primaryArchive.sha256,
    },
    oci: {
      mode: cfg.oci.mode,
      executed: ociExecuted,
      qualification: ociQualification,
      imageId: ociImageId,
      caSmokePassed: ociCaSmokePassed,
      ...(ociBuildOnly ? { buildOnlyImageDigest: ociBuildOnly.digest } : {}),
    },
    outputPaths: {
      manifestFile,
      dockerfilePath,
      primaryArchiveFile: primaryArchive.path,
      pairedArchiveFile: pairedArchive.path,
    },
  };
}
