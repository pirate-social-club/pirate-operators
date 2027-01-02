import { serviceFixture } from "./fixtures/web2-service-interface.ts";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { shipmentRoot } from "./fixtures/web2-shipment-root.ts";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { readPrivateJSON } from "../deploy/linux/installed-records.ts";
import type { CandidateBuildOptions } from "../harness/linux-full-target/build-local-installation.ts";
import {
  buildAndVerifyWeb2Release,
  PINNED_WEB2_IMAGE_BASE,
  renderWeb2ImageRecipe,
  type Web2CommandRunner,
  type Web2ReleaseBuildConfiguration,
  type Web2ReleaseBuildManifest,
} from "../deploy/linux/web2-release-build.ts";
import { runWeb2ReleaseBuildCli } from "../deploy/linux/web2-release-build-cli.ts";
import { packWeb2ReleaseShipment } from "../deploy/linux/web2-release-shipment.ts";

const execFileAsync = promisify(execFile);
const CLI_SCRIPT = join(process.cwd(), "deploy/linux/web2-release-build-cli.ts");
const SOURCE_HEAD = "4ac2f5db223bf5a7997c328637ff479503780439";
const SOURCE_TREE = "ab".repeat(20);
const WORKERD_CONTENT = Buffer.from("#!/bin/sh\nexit 0\n");
const SCHEMA_CONTENT = Buffer.from("# capnp\n");

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

const WORKERD_SHA = sha256(WORKERD_CONTENT);
const SCHEMA_SHA = sha256(SCHEMA_CONTENT);

const CLASSIC_DOCKER_INFO = {
  stdout: JSON.stringify({
    Driver: "overlay2",
    DriverStatus: [["Backing Filesystem", "extfs"]],
  }) + "\n",
  stderr: "",
};
const CONTAINERD_DOCKER_INFO = {
  stdout: JSON.stringify({
    Driver: "overlayfs",
    DriverStatus: [["driver-type", "io.containerd.snapshotter.v1"]],
    DockerRootDir: "/secret/docker-root",
  }) + "\n",
  stderr: "",
};

async function writePrivate(path: string, content: Buffer | string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, 0o600);
}

async function makeTreeWritableForCleanup(root: string) {
  const { readdir } = await import("node:fs/promises");
  async function walk(p: string) {
    const st = await lstat(p).catch(() => null);
    if (!st) return;
    if (st.isDirectory()) {
      await chmod(p, 0o700).catch(() => {});
      for (const name of await readdir(p)) {
        await walk(join(p, name));
      }
    } else if (st.isFile()) {
      await chmod(p, 0o600).catch(() => {});
    }
  }
  await walk(root);
}

// Root CI isolates each test file in its own process. Use one ordinary owner
// for packing and verification, including the receiver's private inbox.
const scratch = process.getuid?.() === 0 ? shipmentRoot() : undefined;
if (scratch) after(() => rm(scratch, { recursive: true, force: true }));

async function createSyntheticReleaseBuildFixture() {
  const root = await mkdtemp(join(scratch ?? tmpdir(), "web2-release-build-test-"));
  await chmod(root, 0o700);

  const sourceRoot = join(root, "checkout");
  await mkdir(join(sourceRoot, "apps/web"), { recursive: true, mode: 0o700 });
  await mkdir(join(sourceRoot, "apps/community-wizard"), {
    recursive: true,
    mode: 0o700,
  });
  await mkdir(join(sourceRoot, "deploy/linux"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(sourceRoot, "deploy/linux/backend-pins.json"),
    JSON.stringify({ imageBase: PINNED_WEB2_IMAGE_BASE }) + "\n",
  );

  const lockRootBytes = Buffer.from(
    JSON.stringify({ name: "pirate-operators", lockfileVersion: 3 }) + "\n",
  );
  const lockWebBytes = Buffer.from(
    JSON.stringify({ name: "pirate-web", lockfileVersion: 3 }) + "\n",
  );
  const lockWizardBytes = Buffer.from(
    JSON.stringify({ name: "pirate-wizard", lockfileVersion: 3 }) + "\n",
  );
  await writeFile(join(sourceRoot, "package-lock.json"), lockRootBytes);
  await writeFile(join(sourceRoot, "apps/web/package-lock.json"), lockWebBytes);
  await writeFile(
    join(sourceRoot, "apps/community-wizard/package-lock.json"),
    lockWizardBytes,
  );

  const prereqDir = join(root, "prereqs");
  await mkdir(prereqDir, { recursive: true, mode: 0o700 });
  const backendPath = join(prereqDir, "backend.ts");
  const wizardDist = join(prereqDir, "wizard-dist");
  const workerdPath = join(prereqDir, "workerd");
  const schemaPath = join(prereqDir, "workerd.capnp");
  const migrationsFile = join(prereqDir, "migrations.json");
  const actorsFile = join(prereqDir, "actors.json");
  await writeFile(backendPath, "export const ok = true;\n");
  await mkdir(wizardDist, { recursive: true, mode: 0o700 });
  await writeFile(join(wizardDist, "index.html"), "<!doctype html>\n");
  await writeFile(workerdPath, WORKERD_CONTENT);
  await writeFile(schemaPath, SCHEMA_CONTENT);
  await writeFile(migrationsFile, "{}\n");
  await writeFile(actorsFile, "[]\n");

  const primaryOut = join(root, "builds", "primary");
  const pairedOut = join(root, "builds", "paired");
  const outputDir = join(root, "release-out");
  await mkdir(join(root, "builds"), { recursive: true, mode: 0o700 });
  await chmod(join(root, "builds"), 0o700);

  const config: Web2ReleaseBuildConfiguration = {
    schema: "pirate.linux-web2-release-build/1",
    build: {
      sourceRoot,
      head: SOURCE_HEAD,
      tree: SOURCE_TREE,
      installationId: "inst-release-build-1",
      hostPidNamespace: "pid:[4026531836]",
      backend: backendPath,
      assets: "apps/web/dist",
      wizardDist,
      workerd: workerdPath,
      workerdSha256: WORKERD_SHA,
      schema: schemaPath,
      schemaSha256: SCHEMA_SHA,
      migrationsFile,
      actorsFile,
      seconds: 300,
    },
    pairedOutputs: {
      primaryOutputDirectory: primaryOut,
      pairedOutputDirectory: pairedOut,
      primaryOperationId: "op-build-primary-1",
      pairedOperationId: "op-build-paired-2",
    },
    oci: {
      imageBase: PINNED_WEB2_IMAGE_BASE,
      uid: 1000,
      gid: 1000,
      installedReleasePath: "/opt/pirate/releases/gen2",
      planDirectory: "/var/lib/pirate/state/configuration",
      mode: "recipe-only",
    },
    outputs: {
      outputDirectory: outputDir,
    },
  };
  const configFile = join(root, "release-build-config.json");
  await writePrivate(configFile, JSON.stringify(config) + "\n");

  const makeSyntheticBuilder = (overrides?: {
    onBuild?: (
      opts: CandidateBuildOptions,
      callIndex: number,
      releaseDir: string,
    ) => Promise<void>;
    tamperSecondBuildFile?: boolean;
    tamperSecondBuildMode?: boolean;
    addSymlinkInSecondBuild?: boolean;
    tamperSecondInventorySha?: boolean;
    normalizedInputDriftOnly?: boolean;
    /** The built .eth page, and whether its recorded digest is wrong. */
    /** carried and changed list the page; unlisted has it without a list; empty
     * has a list but no page. */
    listener?: "carried" | "changed" | "unlisted" | "empty";
  }) => {
    let calls = 0;
    const seenCalls: Array<{
      profile: string | undefined;
      outputDirectory: string;
      operationId: string;
    }> = [];

    const builder = async (opts: CandidateBuildOptions) => {
      const idx = ++calls;
      seenCalls.push({
        profile: opts.profile,
        outputDirectory: opts.outputDirectory,
        operationId: opts.operationId,
      });

      await mkdir(opts.outputDirectory, { mode: 0o700 });
      const releaseDir = join(opts.outputDirectory, "release");

      const entries: Array<{ rel: string; content: Buffer; mode: number }> = [
        {
          rel: "toolchain/node",
          content: Buffer.from("#!/bin/sh\nexit 0\n"),
          mode: 0o555,
        },
        {
          rel: "toolchain/ca-certificates.crt",
          content: Buffer.from(
            "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n",
          ),
          mode: 0o444,
        },
        {
          rel: "toolchain/node_modules/tsx/dist/loader.mjs",
          content: Buffer.from("export {};\n"),
          mode: 0o444,
        },
        {
          rel: "toolchain/node_modules/tsx/package.json",
          content: Buffer.from('{"name":"tsx","version":"4.20.6"}\n'),
          mode: 0o444,
        },
        {
          rel: "service-interface.json",
          content: Buffer.from(serviceFixture),
          mode: 0o444,
        },
        {
          rel: "source/backend.ts",
          content: Buffer.from(
            idx === 2 && overrides?.tamperSecondBuildFile
              ? "export const drifted = true;\n"
              : "export const ok = true;\n",
          ),
          mode: idx === 2 && overrides?.tamperSecondBuildMode ? 0o444 : 0o400,
        },
        {
          rel: "source/package.json",
          content: Buffer.from('{"name":"pirate-operators","type":"module"}\n'),
          mode: 0o444,
        },
        {
          rel: "source/package-lock.json",
          content: lockRootBytes,
          mode: 0o444,
        },
        ...[
          "source/deploy/linux/local-install-main.ts",
          "source/deploy/linux/local-installation.ts",
          "source/deploy/linux/web2-local-installation.ts",
          "source/deploy/linux/web2-launch.ts",
          "source/deploy/linux/web2-service.ts",
          "source/deploy/linux/web2-service-boot.ts",
          "source/deploy/linux/web2-runtime-binding.ts",
          "source/packages/community/web2-native-business-binding.ts",
          "source/services/community-application.ts",
          "source/services/linux-community.ts",
        ].map((rel) => ({
          rel,
          content: Buffer.from(`// ${rel}\n`),
          mode: 0o444,
        })),
        {
          rel: "wizard/index.html",
          content: Buffer.from("<!doctype html>\n"),
          mode: 0o444,
        },
        ...(overrides?.listener && overrides.listener !== "empty"
          ? [{ rel: "listener/inventory.json", content: Buffer.from("{}\n"), mode: 0o444 }]
          : []),
        {
          rel: "workerd",
          content: WORKERD_CONTENT,
          mode: 0o555,
        },
        {
          rel: "workerd.capnp",
          content: SCHEMA_CONTENT,
          mode: 0o444,
        },
        {
          rel: "full-launch.mjs",
          content: Buffer.from("export {};\n"),
          mode: 0o444,
        },
        {
          rel: "migration-plan.json",
          content: Buffer.from('{"schema":"pirate.linux-migration-plan/1"}\n'),
          mode: 0o444,
        },
      ];

      const dirs = new Set<string>([releaseDir]);
      for (const entry of entries) {
        const full = join(releaseDir, entry.rel);
        let cur = dirname(full);
        while (cur !== releaseDir && !dirs.has(cur)) {
          dirs.add(cur);
          cur = dirname(cur);
        }
        await mkdir(dirname(full), { recursive: true, mode: 0o700 });
        await writeFile(full, entry.content, { mode: 0o600 });
        await chmod(full, entry.mode);
      }

      if (idx === 2 && overrides?.addSymlinkInSecondBuild) {
        await symlink("/etc/hosts", join(releaseDir, "evil-link"));
      }

      const files: Record<string, string> = {};
      const sourceHashes: Record<string, string> = {};
      for (const entry of entries) {
        const digest = sha256(entry.content);
        files[entry.rel] = digest;
        if (
          entry.rel.startsWith("source/") &&
          !entry.rel.split("/").includes("node_modules")
        ) {
          sourceHashes[entry.rel.slice(7)] = digest;
        }
      }

      const prefix = `/builder-run-${idx}`;
      const buildInputs = {
        sourceHead: opts.head,
        sourceTree: opts.tree,
        profile: opts.profile,
        backendModules: entries
          .filter((e) => e.rel.startsWith("source/"))
          .map((e) => ({
            source: join(prefix, "src", e.rel.slice(7)),
            output: e.rel,
            sha256: files[e.rel]!,
          })),
        toolchainModules: entries
          .filter((e) => e.rel.startsWith("toolchain/node_modules/"))
          .map((e) => ({
            source: join(prefix, "wizard", e.rel.slice(10)),
            output: e.rel,
            sha256: files[e.rel]!,
          })),
        wizardFiles: [
          {
            source: join(prefix, "wizard-dist/index.html"),
            path: "index.html",
            sha256: files["wizard/index.html"]!,
          },
        ],
        ...(overrides?.listener === "empty" ? { listenerFiles: [] } : {}),
        ...(overrides?.listener === "carried" || overrides?.listener === "changed"
          ? {
              listenerFiles: [
                {
                  source: join(prefix, "listener/inventory.json"),
                  path: "inventory.json",
                  sha256: overrides.listener === "changed" ? "0".repeat(64) : files["listener/inventory.json"]!,
                },
              ],
            }
          : {}),
        nativeModules: [],
        node: {
          path: join(prefix, "bin/node"),
          sha256: files["toolchain/node"]!,
        },
        native: {
          path: join(prefix, "bin/workerd"),
          sha256: files["workerd"]!,
        },
        schema: {
          path: join(prefix, "schema/workerd.capnp"),
          sha256: files["workerd.capnp"]!,
        },
        migrations: [],
        web2Schema: [],
        actorModules:
          idx === 2 && overrides?.normalizedInputDriftOnly
            ? [{ source: "deploy/linux/extra-actor.ts", output: "extra.mjs" }]
            : [],
        licenses: [],
      };
      const buildInputsBytes = Buffer.from(JSON.stringify(buildInputs) + "\n");
      const inventorySha256 = sha256(buildInputsBytes);
      await writeFile(join(opts.outputDirectory, "build-inputs.json"), buildInputsBytes, {
        mode: 0o600,
      });

      const builtArtifacts = {
        releaseSchema: "pirate.complete-linux-web2-release/1",
        files,
        sourceHashes,
        execution: {
          node: "toolchain/node",
          nodeSha256: files["toolchain/node"]!,
          nodeVersion: "v24.18.1",
          loader: "toolchain/node_modules/tsx/dist/loader.mjs",
          tsxVersion: "4.20.6",
          backend: "source/backend.ts",
        },
        output: releaseDir,
        inventorySha256:
          idx === 2 && overrides?.tamperSecondInventorySha
            ? "ff".repeat(32)
            : inventorySha256,
        dockerExecuted: false,
        qualification: "UNRUN",
      };
      await writeFile(
        join(opts.outputDirectory, "built-artifacts.json"),
        JSON.stringify(builtArtifacts) + "\n",
        { mode: 0o600 },
      );

      for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
        await chmod(d, 0o555);
      }

      if (overrides?.onBuild) {
        await overrides.onBuild(opts, idx, releaseDir);
      }

      return {
        output: releaseDir,
        inventorySha256,
        leaseDirectory: join(opts.outputDirectory, "lease"),
        leaseRetained: true,
        qualification: "UNRUN" as const,
      };
    };

    return { builder, seenCalls };
  };

  const cleanup = async () => {
    await makeTreeWritableForCleanup(primaryOut);
    await makeTreeWritableForCleanup(pairedOut);
    await rm(root, { recursive: true, force: true });
  };

  return {
    root,
    sourceRoot,
    config,
    configFile,
    outputDir,
    primaryOut,
    pairedOut,
    makeSyntheticBuilder,
    cleanup,
  };
}

/** What Docker prints for the recipe's steps, the newest first. */
const RELEASE_HISTORY = {
  stdout: [
    ["CMD", 0], ["RUN /bin/sh -c chmod a-w /opt/pirate/releases/gen2 # buildkit", 20_480],
    ["COPY --chown=1000:1000 release/ /opt/pirate/releases/gen2/ # buildkit", 512_000_000],
    ["CMD [\"node\"]", 0],
  ].map(([CreatedBy, Size]) => JSON.stringify({ CreatedBy, Size: String(Size) })).join("\n") + "\n",
  stderr: "",
};

describe("Offline paired Web2 release build comparator and OCI recipe runner", () => {
  it("runs two fresh serial builds, produces identical 0600 GNU tar bytes and private manifest, and renders verified Web2 OCI recipe (recipe-only UNRUN)", async (t) => {
    const fx = await createSyntheticReleaseBuildFixture();
    t.after(() => fx.cleanup());
    const { builder, seenCalls } = fx.makeSyntheticBuilder();

    const outcome = await buildAndVerifyWeb2Release(fx.configFile, {
      builder,
    });

    assert.equal(seenCalls.length, 2);
    assert.equal(seenCalls[0]!.profile, "web2-first-song/1");
    assert.equal(seenCalls[1]!.profile, "web2-first-song/1");
    assert.equal(seenCalls[0]!.outputDirectory, fx.primaryOut);
    assert.equal(seenCalls[1]!.outputDirectory, fx.pairedOut);
    assert.notEqual(seenCalls[0]!.operationId, seenCalls[1]!.operationId);

    assert.equal(outcome.reproducibleBuild.rawInventorySha256Identical, false);
    assert.equal(outcome.reproducibleBuild.normalizedBuildInputsIdentical, true);
    assert.equal(outcome.reproducibleBuild.archiveBytesIdentical, true);
    assert.match(outcome.reproducibleBuild.archiveSha256, /^[a-f0-9]{64}$/);
    assert.equal(outcome.oci.mode, "recipe-only");
    assert.equal(outcome.oci.executed, false);
    assert.equal(outcome.oci.qualification, "UNRUN");
    assert.equal(outcome.oci.imageId, null);

    // Verify private 0600 permissions and byte-identical actual tar archives with single release/ wrapper.
    const primaryTarStat = await lstat(outcome.outputPaths.primaryArchiveFile);
    const manifestStat = await lstat(outcome.outputPaths.manifestFile);
    assert.equal(primaryTarStat.mode & 0o777, 0o600);
    assert.equal(manifestStat.mode & 0o777, 0o600);
    const primaryTarBytes = await readFile(outcome.outputPaths.primaryArchiveFile);
    const pairedTarBytes = await readFile(outcome.outputPaths.pairedArchiveFile);
    assert(primaryTarBytes.equals(pairedTarBytes));
    assert.equal(sha256(primaryTarBytes), outcome.reproducibleBuild.archiveSha256);
    const { stdout: tarList } = await execFileAsync("/usr/bin/tar", [
      "-tf",
      outcome.outputPaths.primaryArchiveFile,
    ]);
    const listedEntries = tarList.trim().split("\n");
    assert(listedEntries.every((e) => e === "release/" || e.startsWith("release/")));
    assert(listedEntries.includes("release/source/backend.ts"));

    const manifestRaw = await readFile(outcome.outputPaths.manifestFile, "utf8");
    assert(!/privateKey|sessionCookie|sessionSecret/i.test(manifestRaw));
    const manifest = await readPrivateJSON<Web2ReleaseBuildManifest>(
      outcome.outputPaths.manifestFile,
    );
    assert.equal(manifest.schema, "pirate.linux-web2-release-build-manifest/1");
    assert.match(manifest.migrationPlanSha256, /^[a-f0-9]{64}$/);
    assert.equal(
      manifest.reproducibleBuild.primaryArchiveSha256,
      manifest.reproducibleBuild.pairedArchiveSha256,
    );

    const dockerfile = await readFile(outcome.outputPaths.dockerfilePath, "utf8");
    assert(dockerfile.includes(`FROM ${PINNED_WEB2_IMAGE_BASE}\n`));
    assert(
      dockerfile.includes(
        "COPY --chmod=0644 release/toolchain/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt\n",
      ),
    );
    assert(
      dockerfile.includes(
        "RUN mkdir -p /etc/ssl/certs && chmod 0755 /etc/ssl /etc/ssl/certs\n",
      ),
    );
    assert(dockerfile.includes("USER 1000:1000\n"));
    assert(
      dockerfile.includes(
        `ENTRYPOINT ["/opt/pirate/releases/gen2/toolchain/node"]\n`,
      ),
    );
    assert(
      dockerfile.includes(
        `CMD ["/opt/pirate/releases/gen2/full-launch.mjs","/var/lib/pirate/state/configuration/web2-launch.json"]\n`,
      ),
    );
    assert(!dockerfile.includes("local-install-main.ts"));

    // Re-running with existing paired build dirs refuses before touching output dir.
    await assert.rejects(
      () => buildAndVerifyWeb2Release(fx.configFile, { builder }),
      /web2_release_build_primary_dir_exists/,
    );
    // Re-running with fresh paired build dirs into the existing output directory refuses (no-clobber).
    const retryOutCfg = join(fx.root, "retry-existing-out.json");
    await writePrivate(
      retryOutCfg,
      JSON.stringify({
        ...fx.config,
        pairedOutputs: {
          primaryOutputDirectory: join(fx.root, "builds", "primary-2"),
          pairedOutputDirectory: join(fx.root, "builds", "paired-2"),
          primaryOperationId: "op-build-primary-3",
          pairedOperationId: "op-build-paired-4",
        },
      }) + "\n",
    );
    await assert.rejects(
      () => buildAndVerifyWeb2Release(retryOutCfg, { builder }),
      /web2_release_build_output_directory_exists/,
    );
  });

  it("exercises actual OCI build/inspect/CA-smoke argv contract via injected command transport and rejects inspect/smoke failures", async (t) => {
    const fx = await createSyntheticReleaseBuildFixture();
    t.after(() => fx.cleanup());
    const { builder } = fx.makeSyntheticBuilder();

    const smokeConfigFile = join(fx.root, "oci-smoke-config.json");
    const smokeOutDir = join(fx.root, "release-out-smoke");
    await writePrivate(
      smokeConfigFile,
      JSON.stringify({
        ...fx.config,
        oci: {
          ...fx.config.oci,
          mode: "build-and-smoke",
          imageTag: "pirate-web2-candidate:test",
        },
        outputs: { outputDirectory: smokeOutDir },
      }) + "\n",
    );

    const fakeImageId = "sha256:" + "cc".repeat(32);
    const fakeContainerId = "dd".repeat(32);
    const commands: Array<{ executable: string; argv: string[] }> = [];

    const makeCommandRunner = (opts?: {
      badInspectUser?: boolean;
      repeatedFiles?: boolean;
      failSmokeStart?: boolean;
      malformedCreateStdout?: boolean;
      log?: Array<{ executable: string; argv: string[] }>;
    }): Web2CommandRunner => {
      const sink = opts?.log ?? commands;
      return async (executable, argv) => {
        sink.push({ executable, argv: [...argv] });
        assert.equal(executable, "/usr/bin/docker");
        assert(!argv.includes("--privileged"));
        if (argv[0] === "info") return CLASSIC_DOCKER_INFO;
        if (argv[0] === "build") {
          assert(argv.includes("--network=none"));
          const iidIdx = argv.indexOf("--iidfile");
          assert(iidIdx >= 0 && argv[iidIdx + 1]);
          await writeFile(argv[iidIdx + 1]!, fakeImageId + "\n");
          return { stdout: "", stderr: "" };
        }
        if (argv[0] === "image" && argv[1] === "history") return opts?.repeatedFiles
          ? { ...RELEASE_HISTORY, stdout: RELEASE_HISTORY.stdout.replace('"20480"', '"512000000"') }
          : RELEASE_HISTORY;
        if (argv[0] === "image" && argv[1] === "inspect") {
          assert.equal(argv[argv.length - 1], fakeImageId);
          return {
            stdout: JSON.stringify({
              Id: fakeImageId,
              Config: {
                User: opts?.badInspectUser ? "0:0" : "1000:1000",
                Entrypoint: ["/opt/pirate/releases/gen2/toolchain/node"],
                Cmd: [
                  "/opt/pirate/releases/gen2/full-launch.mjs",
                  "/var/lib/pirate/state/configuration/web2-launch.json",
                ],
              },
            }),
            stderr: "",
          };
        }
        if (argv[0] === "container" && argv[1] === "create") {
          assert(argv.includes("--pull=never"));
          assert(argv.includes("--read-only"));
          assert(argv.includes("1000:1000"));
          assert(argv.includes(fakeImageId));
          return {
            stdout: opts?.malformedCreateStdout
              ? "--all-not-a-container-id\n"
              : fakeContainerId + "\n",
            stderr: "",
          };
        }
        if (argv[0] === "container" && argv[1] === "start") {
          if (opts?.failSmokeStart) {
            throw new Error("ca_smoke_exit_1");
          }
          return { stdout: "", stderr: "" };
        }
        if (argv[0] === "container" && argv[1] === "rm") {
          return { stdout: "", stderr: "" };
        }
        throw new Error("unexpected_docker_command");
      };
    };

    const outcome = await buildAndVerifyWeb2Release(smokeConfigFile, {
      builder,
      commandRunner: makeCommandRunner(),
    });
    assert.equal(outcome.oci.mode, "build-and-smoke");
    assert.equal(outcome.oci.executed, true);
    assert.equal(outcome.oci.imageId, fakeImageId);
    assert.equal(outcome.oci.caSmokePassed, true);
    assert.equal(outcome.oci.qualification, "OCI_BUILD_AND_CA_SMOKE_PASSED");
    assert.deepEqual(
      commands.map((c) => c.argv.slice(0, 2).join(" ")),
      [
        "info --format",
        "build --network=none",
        "image inspect",
        "image history",
        "container create",
        "container start",
        "container rm",
      ],
    );

    // Negative: wrong inspected Config.User fails closed before smoke container create.
    const fxBadInspect = await createSyntheticReleaseBuildFixture();
    t.after(() => fxBadInspect.cleanup());
    const badInspectCfg = join(fxBadInspect.root, "bad-inspect.json");
    await writePrivate(
      badInspectCfg,
      JSON.stringify({
        ...fxBadInspect.config,
        oci: {
          ...fxBadInspect.config.oci,
          mode: "build-and-smoke",
          imageTag: "pirate-web2-candidate:bad-inspect",
        },
      }) + "\n",
    );
    await assert.rejects(
      () =>
        buildAndVerifyWeb2Release(badInspectCfg, {
          builder: fxBadInspect.makeSyntheticBuilder().builder,
          commandRunner: makeCommandRunner({ badInspectUser: true }),
        }),
      /web2_release_build_oci_inspect_mismatch/,
    );

    // Negative: a later step stored the release again. No container is started from that image.
    const fxRepeated = await createSyntheticReleaseBuildFixture();
    t.after(() => fxRepeated.cleanup());
    const repeatedCfg = join(fxRepeated.root, "repeated.json");
    await writePrivate(repeatedCfg, JSON.stringify({ ...fxRepeated.config,
      oci: { ...fxRepeated.config.oci, mode: "build-and-smoke", imageTag: "pirate-web2-candidate:repeated" } }) + "\n");
    const repeatedLog: Array<{ executable: string; argv: string[] }> = [];
    await assert.rejects(
      () => buildAndVerifyWeb2Release(repeatedCfg, {
        builder: fxRepeated.makeSyntheticBuilder().builder,
        commandRunner: makeCommandRunner({ repeatedFiles: true, log: repeatedLog }),
      }),
      { message: "web2_release_build_oci_files_repeated" },
    );
    assert(repeatedLog.every((c) => c.argv[0] !== "container"));

    // Negative: failed CA smoke container start fails closed and cleans up the exact container ID.
    const fxBadSmoke = await createSyntheticReleaseBuildFixture();
    t.after(() => fxBadSmoke.cleanup());
    const badSmokeCfg = join(fxBadSmoke.root, "bad-smoke.json");
    await writePrivate(
      badSmokeCfg,
      JSON.stringify({
        ...fxBadSmoke.config,
        oci: {
          ...fxBadSmoke.config.oci,
          mode: "build-and-smoke",
          imageTag: "pirate-web2-candidate:bad-smoke",
        },
      }) + "\n",
    );
    const badSmokeLog: Array<{ executable: string; argv: string[] }> = [];
    await assert.rejects(
      () =>
        buildAndVerifyWeb2Release(badSmokeCfg, {
          builder: fxBadSmoke.makeSyntheticBuilder().builder,
          commandRunner: makeCommandRunner({
            failSmokeStart: true,
            log: badSmokeLog,
          }),
        }),
      { message: "web2_release_build_oci_smoke_start_failed" },
    );
    assert(
      badSmokeLog.some(
        (c) =>
          c.argv[0] === "container" &&
          c.argv[1] === "rm" &&
          c.argv[2] === "--force" &&
          c.argv[3] === fakeContainerId,
      ),
      "failed smoke start must invoke container rm --force on the verified container ID",
    );

    // Negative: malformed container create stdout must fail closed with ZERO container rm calls.
    const fxBadCreate = await createSyntheticReleaseBuildFixture();
    t.after(() => fxBadCreate.cleanup());
    const badCreateCfg = join(fxBadCreate.root, "bad-create.json");
    await writePrivate(
      badCreateCfg,
      JSON.stringify({
        ...fxBadCreate.config,
        oci: {
          ...fxBadCreate.config.oci,
          mode: "build-and-smoke",
          imageTag: "pirate-web2-candidate:bad-create",
        },
      }) + "\n",
    );
    const badCreateLog: Array<{ executable: string; argv: string[] }> = [];
    await assert.rejects(
      () =>
        buildAndVerifyWeb2Release(badCreateCfg, {
          builder: fxBadCreate.makeSyntheticBuilder().builder,
          commandRunner: makeCommandRunner({
            malformedCreateStdout: true,
            log: badCreateLog,
          }),
        }),
      /web2_release_build_oci_smoke_container_invalid/,
    );
    assert.equal(
      badCreateLog.some((c) => c.argv[0] === "container" && c.argv[1] === "rm"),
      false,
      "malformed create stdout must never be passed to container rm --force",
    );
  });

  it("fails closed on paired drift, normalized-only input drift, wrong mode, symlinks, inventory tampering, lockfile drift, bad config, and CLI args", async (t) => {
    // 1. Paired build file content drift.
    const fx1 = await createSyntheticReleaseBuildFixture();
    t.after(() => fx1.cleanup());
    await assert.rejects(
      () =>
        buildAndVerifyWeb2Release(fx1.configFile, {
          builder: fx1.makeSyntheticBuilder({ tamperSecondBuildFile: true })
            .builder,
        }),
      /web2_release_build_paired_drift/,
    );

    // 2. Normalized-only build-inputs drift (identical release files, different actorModules).
    const fxNorm = await createSyntheticReleaseBuildFixture();
    t.after(() => fxNorm.cleanup());
    await assert.rejects(
      () =>
        buildAndVerifyWeb2Release(fxNorm.configFile, {
          builder: fxNorm.makeSyntheticBuilder({ normalizedInputDriftOnly: true })
            .builder,
        }),
      /web2_release_build_paired_drift/,
    );

    // The .eth page is optional. A carried one must have its recorded bytes.
    for (const listener of ["carried", "changed", "unlisted", "empty"] as const) {
      const fxPage = await createSyntheticReleaseBuildFixture();
      t.after(() => fxPage.cleanup());
      const built = buildAndVerifyWeb2Release(fxPage.configFile, {
        builder: fxPage.makeSyntheticBuilder({ listener }).builder,
      });
      if (listener === "carried") await built;
      else await assert.rejects(() => built, /web2_release_build_inventory_disk_mismatch/, listener);
    }

    // 3. Wrong release-tree mode (source/backend.ts 0444 instead of 0400).
    const fx2 = await createSyntheticReleaseBuildFixture();
    t.after(() => fx2.cleanup());
    await assert.rejects(
      () =>
        buildAndVerifyWeb2Release(fx2.configFile, {
          builder: fx2.makeSyntheticBuilder({ tamperSecondBuildMode: true })
            .builder,
        }),
      /web2_release_build_mode_invalid/,
    );

    // 4. Symlink inside release tree refused.
    const fx3 = await createSyntheticReleaseBuildFixture();
    t.after(() => fx3.cleanup());
    await assert.rejects(
      () =>
        buildAndVerifyWeb2Release(fx3.configFile, {
          builder: fx3.makeSyntheticBuilder({ addSymlinkInSecondBuild: true })
            .builder,
        }),
      /web2_release_build_symlink_refused/,
    );

    // 5. Raw build-inputs.json SHA-256 mismatch against built-artifacts.json inventorySha256.
    const fx4 = await createSyntheticReleaseBuildFixture();
    t.after(() => fx4.cleanup());
    await assert.rejects(
      () =>
        buildAndVerifyWeb2Release(fx4.configFile, {
          builder: fx4.makeSyntheticBuilder({ tamperSecondInventorySha: true })
            .builder,
        }),
      /web2_release_build_inventory_digest_mismatch/,
    );

    // 6. Lockfile mutated between build 1 and build 2 must fail closed.
    const fx5 = await createSyntheticReleaseBuildFixture();
    t.after(() => fx5.cleanup());
    await assert.rejects(
      () =>
        buildAndVerifyWeb2Release(fx5.configFile, {
          builder: fx5.makeSyntheticBuilder({
            onBuild: async (_opts, idx) => {
              if (idx === 1) {
                await writeFile(
                  join(fx5.sourceRoot, "apps/web/package-lock.json"),
                  '{"mutated":true}\n',
                );
              }
            },
          }).builder,
        }),
      /web2_release_build_lockfile_changed/,
    );

    // 7. Wrong config (embedded secret or invalid schema) refused.
    const badCfgPath = join(fx5.root, "bad-secret-config.json");
    await writePrivate(
      badCfgPath,
      JSON.stringify({
        ...fx5.config,
        pairedOutputs: {
          ...fx5.config.pairedOutputs,
          primaryOperationId: "privateKey-leak",
        },
      }) + "\n",
    );
    await assert.rejects(
      () => buildAndVerifyWeb2Release(badCfgPath),
      /web2_release_build_secret_refused/,
    );

    // 8. CLI rejects invalid args with safe JSON error code on stderr.
    const cliErr = await execFileAsync(process.execPath, [
      CLI_SCRIPT,
      "--bad-flag",
    ]).then(
      () => null,
      (error) => error as { code?: number; stderr?: string; stdout?: string },
    );
    assert(cliErr !== null && cliErr.code === 1);
    assert.equal(cliErr.stdout, "");
    assert.deepEqual(JSON.parse(cliErr.stderr ?? ""), {
      error: "web2_release_build_cli_args_invalid",
    });

    // 9. Recipe verification refuses non-1000 uid/gid or unpinned base image.
    assert.throws(
      () =>
        renderWeb2ImageRecipe({
          imageBase: "node:24-bookworm-slim",
          uid: 1000,
          gid: 1000,
          installedReleasePath: "/opt/pirate/releases/gen2",
          planDirectory: "/var/lib/pirate/state/configuration",
        }),
      /pinned_base_image_required/,
    );
    assert.throws(
      () =>
        renderWeb2ImageRecipe({
          imageBase: PINNED_WEB2_IMAGE_BASE,
          uid: 0,
          gid: 0,
          installedReleasePath: "/opt/pirate/releases/gen2",
          planDirectory: "/var/lib/pirate/state/configuration",
        }),
      /web2_release_build_oci_user_invalid/,
    );
  });

  it("classifies OCI build, inspect, and smoke failures into safe literal codes without leaking stderr, arguments, or paths, and retains timeout bounds", async (t) => {
    const fakeImageId = "sha256:" + "ee".repeat(32);
    const fakeContainerId = "ff".repeat(32);
    const makeExecError = (
      message: string,
      props: Record<string, unknown>,
    ): Error => Object.assign(new Error(message), props);

    const cases: Array<{
      label: string;
      phase: "build" | "inspect" | "inspect_json" | "smoke_create" | "smoke_start";
      error?: Error;
      expectedCode: string;
      expectContainerRm: boolean;
    }> = [
      {
        label: "build timeout",
        phase: "build",
        error: makeExecError(
          "Command failed: /usr/bin/docker build --tag pirate-web2-candidate:test /secret/build/context",
          {
            code: null,
            killed: true,
            signal: "SIGTERM",
            stderr: "secret-stderr-line /secret/build/context",
          },
        ),
        expectedCode: "web2_release_build_oci_build_timeout",
        expectContainerRm: false,
      },
      {
        label: "build non-zero exit",
        phase: "build",
        error: makeExecError(
          "Command failed: /usr/bin/docker build --tag pirate-web2-candidate:test /secret/build/context",
          {
            code: 1,
            killed: false,
            signal: null,
            stderr: "secret-stderr-line /secret/build/context",
          },
        ),
        expectedCode: "web2_release_build_oci_build_exit_failed",
        expectContainerRm: false,
      },
      {
        label: "build external signal",
        phase: "build",
        error: makeExecError(
          "Command failed: /usr/bin/docker build --tag pirate-web2-candidate:test /secret/build/context",
          {
            code: null,
            killed: false,
            signal: "SIGKILL",
            stderr: "secret-stderr-line /secret/build/context",
          },
        ),
        expectedCode: "web2_release_build_oci_build_signaled",
        expectContainerRm: false,
      },
      {
        label: "build output limit",
        phase: "build",
        error: makeExecError("stdout maxBuffer length exceeded", {
          code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          killed: true,
          signal: "SIGTERM",
          stderr: "secret-stderr-line /secret/build/context",
        }),
        expectedCode: "web2_release_build_oci_build_output_limit",
        expectContainerRm: false,
      },
      {
        label: "build spawn failure",
        phase: "build",
        error: makeExecError("spawn /usr/bin/docker ENOENT", {
          code: "ENOENT",
          syscall: "spawn /usr/bin/docker",
        }),
        expectedCode: "web2_release_build_oci_build_spawn_failed",
        expectContainerRm: false,
      },
      {
        label: "inspect timeout",
        phase: "inspect",
        error: makeExecError(
          "Command failed: /usr/bin/docker image inspect --format {{json .}} sha256:ee",
          {
            code: null,
            killed: true,
            signal: "SIGTERM",
            stderr: "secret-stderr-line /secret/inspect",
          },
        ),
        expectedCode: "web2_release_build_oci_inspect_timeout",
        expectContainerRm: false,
      },
      {
        label: "inspect non-zero exit",
        phase: "inspect",
        error: makeExecError(
          "Command failed: /usr/bin/docker image inspect --format {{json .}} sha256:ee",
          {
            code: 1,
            killed: false,
            signal: null,
            stderr: "secret-stderr-line /secret/inspect",
          },
        ),
        expectedCode: "web2_release_build_oci_inspect_exit_failed",
        expectContainerRm: false,
      },
      {
        label: "inspect invalid json",
        phase: "inspect_json",
        expectedCode: "web2_release_build_oci_inspect_invalid_json",
        expectContainerRm: false,
      },
      {
        label: "smoke create timeout",
        phase: "smoke_create",
        error: makeExecError(
          "Command failed: /usr/bin/docker container create --pull=never /secret/smoke",
          {
            code: null,
            killed: true,
            signal: "SIGTERM",
            stderr: "secret-stderr-line /secret/smoke",
          },
        ),
        expectedCode: "web2_release_build_oci_smoke_create_timeout",
        expectContainerRm: false,
      },
      {
        label: "smoke create non-zero exit",
        phase: "smoke_create",
        error: makeExecError(
          "Command failed: /usr/bin/docker container create --pull=never /secret/smoke",
          {
            code: 125,
            killed: false,
            signal: null,
            stderr: "secret-stderr-line /secret/smoke",
          },
        ),
        expectedCode: "web2_release_build_oci_smoke_create_exit_failed",
        expectContainerRm: false,
      },
      {
        label: "smoke start timeout",
        phase: "smoke_start",
        error: makeExecError(
          "Command failed: /usr/bin/docker container start --attach /secret/smoke",
          {
            code: null,
            killed: true,
            signal: "SIGTERM",
            stderr: "secret-stderr-line /secret/smoke",
          },
        ),
        expectedCode: "web2_release_build_oci_smoke_start_timeout",
        expectContainerRm: true,
      },
      {
        label: "smoke start non-zero exit",
        phase: "smoke_start",
        error: makeExecError(
          "Command failed: /usr/bin/docker container start --attach /secret/smoke",
          {
            code: 1,
            killed: false,
            signal: null,
            stderr: "secret-stderr-line /secret/smoke",
          },
        ),
        expectedCode: "web2_release_build_oci_smoke_start_exit_failed",
        expectContainerRm: true,
      },
    ];

    for (const entry of cases) {
      const fx = await createSyntheticReleaseBuildFixture();
      t.after(() => fx.cleanup());
      const cfgFile = join(fx.root, "oci-fail-config.json");
      await writePrivate(
        cfgFile,
        JSON.stringify({
          ...fx.config,
          oci: {
            ...fx.config.oci,
            mode: "build-and-smoke",
            imageTag: "pirate-web2-candidate:test",
          },
        }) + "\n",
      );

      const seen: Array<{ argv: string[]; timeout: number }> = [];
      const commandRunner: Web2CommandRunner = async (
        executable,
        argv,
        options,
      ) => {
        assert.equal(executable, "/usr/bin/docker");
        seen.push({ argv: [...argv], timeout: options.timeout });
        if (argv[0] === "info") {
          assert.equal(options.timeout, 30_000);
          return CLASSIC_DOCKER_INFO;
        }
        if (argv[0] === "build") {
          assert.equal(options.timeout, 600_000);
          if (entry.phase === "build") throw entry.error!;
          const iidIdx = argv.indexOf("--iidfile");
          assert(iidIdx >= 0 && argv[iidIdx + 1]);
          await writeFile(argv[iidIdx + 1]!, fakeImageId + "\n");
          return { stdout: "", stderr: "" };
        }
        if (argv[0] === "image" && argv[1] === "history") return RELEASE_HISTORY;
        if (argv[0] === "image" && argv[1] === "inspect") {
          assert.equal(options.timeout, 30_000);
          if (entry.phase === "inspect") throw entry.error!;
          if (entry.phase === "inspect_json") {
            return { stdout: "not-json /secret/inspect", stderr: "" };
          }
          return {
            stdout: JSON.stringify({
              Id: fakeImageId,
              Config: {
                User: "1000:1000",
                Entrypoint: ["/opt/pirate/releases/gen2/toolchain/node"],
                Cmd: [
                  "/opt/pirate/releases/gen2/full-launch.mjs",
                  "/var/lib/pirate/state/configuration/web2-launch.json",
                ],
              },
            }),
            stderr: "",
          };
        }
        if (argv[0] === "container" && argv[1] === "create") {
          assert.equal(options.timeout, 30_000);
          if (entry.phase === "smoke_create") throw entry.error!;
          return { stdout: fakeContainerId + "\n", stderr: "" };
        }
        if (argv[0] === "container" && argv[1] === "start") {
          assert.equal(options.timeout, 30_000);
          if (entry.phase === "smoke_start") throw entry.error!;
          return { stdout: "", stderr: "" };
        }
        if (argv[0] === "container" && argv[1] === "rm") {
          assert.equal(options.timeout, 30_000);
          return { stdout: "", stderr: "" };
        }
        throw new Error("unexpected_docker_command");
      };

      let caught: unknown;
      try {
        await buildAndVerifyWeb2Release(cfgFile, {
          builder: fx.makeSyntheticBuilder().builder,
          commandRunner,
        });
      } catch (error) {
        caught = error;
      }
      assert(caught instanceof Error, `expected Error for ${entry.label}`);
      assert.equal(caught.message, entry.expectedCode);
      assert(!caught.message.includes("Command"));
      assert(!caught.message.includes("/usr/bin/docker"));
      assert(!caught.message.includes("--tag"));
      assert(!caught.message.includes("/secret/"));
      assert(!caught.message.includes("secret-stderr-line"));
      const rmCalled = seen.some(
        (c) =>
          c.argv[0] === "container" &&
          c.argv[1] === "rm" &&
          c.argv[2] === "--force" &&
          c.argv[3] === fakeContainerId,
      );
      assert.equal(rmCalled, entry.expectContainerRm, entry.label);
    }

    // CLI never leaks first-word prose tokens ("Expected", "ENOENT", "Command") or paths on raw runtime errors.
    const fxCli = await createSyntheticReleaseBuildFixture();
    t.after(() => fxCli.cleanup());

    const invalidJsonCfg = join(fxCli.root, "invalid-json-config.json");
    await writePrivate(invalidJsonCfg, "{not-valid-json\n");
    const jsonCliErr = await execFileAsync(process.execPath, [
      CLI_SCRIPT,
      "--config",
      invalidJsonCfg,
    ]).then(
      () => null,
      (error) => error as { code?: number; stderr?: string; stdout?: string },
    );
    assert(jsonCliErr !== null && jsonCliErr.code === 1);
    assert.equal(jsonCliErr.stdout, "");
    assert.deepEqual(JSON.parse(jsonCliErr.stderr ?? ""), {
      error: "web2_release_build_failed",
    });
    assert(!(jsonCliErr.stderr ?? "").includes(fxCli.root));

    const missingCfg = join(fxCli.root, "missing-dir", "secret-config.json");
    const missingCliErr = await execFileAsync(process.execPath, [
      CLI_SCRIPT,
      "--config",
      missingCfg,
    ]).then(
      () => null,
      (error) => error as { code?: number; stderr?: string; stdout?: string },
    );
    assert(missingCliErr !== null && missingCliErr.code === 1);
    assert.equal(missingCliErr.stdout, "");
    assert.deepEqual(JSON.parse(missingCliErr.stderr ?? ""), {
      error: "web2_release_build_failed",
    });
    assert(!(missingCliErr.stderr ?? "").includes(fxCli.root));
  });

  describe("Docker image store precheck", () => {
    const setup = async (
      t: { after: (fn: () => Promise<void>) => void },
      info: () => Promise<{ stdout: string; stderr: string }>,
      oci: Record<string, unknown> = {
        mode: "build-and-smoke",
        imageTag: "pirate-web2-candidate:store",
      },
    ) => {
      const fx = await createSyntheticReleaseBuildFixture();
      t.after(() => fx.cleanup());
      const configFile = join(fx.root, "store-config.json");
      await writePrivate(
        configFile,
        JSON.stringify({ ...fx.config, oci: { ...fx.config.oci, ...oci } }) + "\n",
      );
      const { builder: synthetic } = fx.makeSyntheticBuilder();
      const steps: string[] = [];
      const builder = async (opts: CandidateBuildOptions) => {
        steps.push("release build");
        return synthetic(opts);
      };
      const commandRunner: Web2CommandRunner = async (executable, argv, options) => {
        assert.equal(executable, "/usr/bin/docker");
        steps.push("docker " + argv[0]);
        if (argv[0] === "info") {
          assert.deepEqual(argv, ["info", "--format", "{{json .}}"]);
          assert.equal(options.timeout, 30_000);
          return info();
        }
        // Reaching the image build is all these tests need to know.
        throw new Error("image_build_reached");
      };
      const absent = async () => {
        for (const dir of [
          fx.config.pairedOutputs.primaryOutputDirectory,
          fx.config.pairedOutputs.pairedOutputDirectory,
          fx.config.outputs.outputDirectory,
        ]) {
          await assert.rejects(lstat(dir), { code: "ENOENT" });
        }
      };
      return { configFile, options: { builder, commandRunner }, steps, absent };
    };

    it("refuses the containerd store before any build step and leaves the configuration reusable", async (t) => {
      let info = CONTAINERD_DOCKER_INFO;
      const s = await setup(t, async () => info);
      await assert.rejects(buildAndVerifyWeb2Release(s.configFile, s.options), {
        message: "web2_release_build_oci_store_unsupported",
        status: 409,
      });
      assert.deepEqual(s.steps, ["docker info"]);
      await s.absent();

      // The same file works once the daemon uses the classic store.
      info = CLASSIC_DOCKER_INFO;
      s.steps.length = 0;
      await assert.rejects(buildAndVerifyWeb2Release(s.configFile, s.options), {
        message: "web2_release_build_oci_build_failed",
      });
      assert.deepEqual(s.steps, [
        "docker info",
        "release build",
        "release build",
        "docker build",
      ]);
    });

    it("prints the code and the classic export guidance, and nothing from the daemon", async (t) => {
      const s = await setup(t, async () => CONTAINERD_DOCKER_INFO);
      let stderr = "";
      const write = t.mock.method(process.stderr, "write", (text: string) => {
        stderr += text;
        return true;
      });
      const status = await runWeb2ReleaseBuildCli(["--config", s.configFile], s.options);
      write.mock.restore();
      assert.equal(status, 1);
      const { error, guidance, ...rest } = JSON.parse(stderr);
      assert.equal(error, "web2_release_build_oci_store_unsupported");
      assert.deepEqual(rest, {});
      assert.match(guidance, /overlay2/);
      assert.match(guidance, /docker image save/);
      assert(!stderr.includes("/secret/"));
    });

    it("refuses a store it cannot identify", async (t) => {
      for (const stdout of [
        "not-json /secret/docker-root",
        "null",
        "{}",
        JSON.stringify({ Driver: "overlayfs" }),
        JSON.stringify({ Driver: "btrfs", DriverStatus: null }),
        JSON.stringify({ Driver: "overlay2", DriverStatus: [["driver-type", "io.containerd.snapshotter.v1"]] }),
      ]) {
        const s = await setup(t, async () => ({ stdout, stderr: "" }));
        await assert.rejects(
          buildAndVerifyWeb2Release(s.configFile, s.options),
          { message: "web2_release_build_oci_store_unrecognized" },
          stdout,
        );
        assert.deepEqual(s.steps, ["docker info"], stdout);
        await s.absent();
      }
    });

    it("classifies a failed query without leaking its output", async (t) => {
      for (const [props, cause] of [
        [{ code: "ENOENT" }, "spawn_failed"],
        [{ code: 1 }, "exit_failed"],
        [{ code: null, killed: true }, "timeout"],
      ] as const) {
        const s = await setup(t, async () => {
          throw Object.assign(new Error("Command failed: /secret/socket"), props);
        });
        await assert.rejects(buildAndVerifyWeb2Release(s.configFile, s.options), {
          message: "web2_release_build_oci_store_check_" + cause,
        });
        assert.deepEqual(s.steps, ["docker info"]);
        await s.absent();
      }
    });

    it("never contacts Docker in recipe-only mode", async (t) => {
      const s = await setup(t, async () => CONTAINERD_DOCKER_INFO, {});
      const outcome = await buildAndVerifyWeb2Release(s.configFile, s.options);
      assert.equal(outcome.oci.executed, false);
      assert.deepEqual(s.steps, ["release build", "release build"]);
    });
  });

  describe("external classic export from a containerd engine", () => {
    const INDEX_DIGEST = "sha256:" + "ab".repeat(32);
    const RECORD = "classic-export-required.json";
    const MANIFEST = "release-build-manifest.json";
    const RECEIVER = "web2-release-shipment-cli.py";
    const runtime = {
      User: "1000:1000",
      Entrypoint: ["/opt/pirate/releases/gen2/toolchain/node"],
      Cmd: [
        "/opt/pirate/releases/gen2/full-launch.mjs",
        "/var/lib/pirate/state/configuration/web2-launch.json",
      ],
      Env: ["PATH=/usr/bin", "NODE_PATH="],
    };
    const LAYER = Buffer.alloc(1024, 7);
    const pinned = (digest: string) => "blobs/sha256/" + digest;

    /** What `docker image save` writes on a classic daemon. */
    async function writeExport(
      path: string,
      change: {
        layer?: Buffer; config?: Record<string, unknown>; image?: Record<string, unknown>; tags?: string[];
      } = {},
    ) {
      const dir = await mkdtemp(join(dirname(path), "save-"));
      const layer = change.layer ?? LAYER;
      const config = JSON.stringify({
        architecture: "amd64",
        os: "linux",
        config: { ...runtime, OnBuild: null, Labels: {}, ...change.config },
        rootfs: { type: "layers", diff_ids: ["sha256:" + sha256(layer)] },
        ...change.image,
      });
      const manifest = JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: {
          mediaType: "application/vnd.oci.image.config.v1+json",
          digest: "sha256:" + sha256(config),
          size: Buffer.byteLength(config),
        },
        layers: [{
          mediaType: "application/vnd.oci.image.layer.v1.tar",
          digest: "sha256:" + sha256(layer),
          size: layer.length,
        }],
      });
      for (const blob of [layer, config, manifest]) {
        await writePrivate(join(dir, pinned(sha256(blob))), blob);
      }
      await writePrivate(join(dir, "oci-layout"), '{"imageLayoutVersion":"1.0.0"}');
      await writePrivate(join(dir, "index.json"), JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [{
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest: "sha256:" + sha256(manifest),
          size: Buffer.byteLength(manifest),
        }],
      }));
      await writePrivate(join(dir, "manifest.json"), JSON.stringify([{
        Config: pinned(sha256(config)),
        RepoTags: change.tags ?? null,
        Layers: [pinned(sha256(layer))],
      }]));
      await execFileAsync("/usr/bin/tar", ["--format=gnu", "-cf", path, "-C", dir,
        "oci-layout", "index.json", "manifest.json", "blobs"]);
      await chmod(path, 0o600);
      return { imageTar: path, imageSha256: sha256(await readFile(path)), imageId: "sha256:" + sha256(config) };
    }

    async function setup(
      t: { after: (fn: () => Promise<void>) => void },
      oci: Record<string, unknown> = {},
      info = CONTAINERD_DOCKER_INFO,
      inspect: Record<string, unknown> = {},
    ) {
      const fx = await createSyntheticReleaseBuildFixture();
      t.after(() => fx.cleanup());
      const configFile = join(fx.root, "external-config.json");
      await writePrivate(configFile, JSON.stringify({
        ...fx.config,
        oci: {
          ...fx.config.oci,
          mode: "build-and-smoke",
          imageTag: "pirate-web2-candidate:external",
          classicExport: "external",
          ...oci,
        },
      }) + "\n");
      const steps: string[] = [];
      const commandRunner: Web2CommandRunner = async (_executable, argv) => {
        steps.push(argv[0] === "image" || argv[0] === "container" ? argv.slice(0, 2).join(" ") : argv[0]!);
        if (argv[0] === "info") return info;
        if (argv[0] === "build") await writeFile(argv[argv.indexOf("--iidfile") + 1]!, INDEX_DIGEST);
        if (argv[0] === "image" && argv[1] === "history") return RELEASE_HISTORY;
        const stdout = argv[0] === "image"
          ? JSON.stringify({
              Id: INDEX_DIGEST,
              Descriptor: { mediaType: "application/vnd.oci.image.index.v1+json", digest: INDEX_DIGEST, size: 856 },
              Os: "linux",
              Architecture: "amd64",
              Config: runtime,
              RootFS: { Type: "layers", Layers: ["sha256:" + sha256(LAYER)] },
              ...inspect,
            })
          : argv[1] === "create" ? "dd".repeat(32) : "";
        return { stdout, stderr: "" };
      };
      const outDir = fx.config.outputs.outputDirectory;
      const build = () => buildAndVerifyWeb2Release(configFile, {
        builder: fx.makeSyntheticBuilder().builder, commandRunner,
      });
      const request = join(fx.root, "request.json");
      const cli = async (argv: string[]) => {
        let stdout = "", stderr = "";
        const out = t_mock(process.stdout, (text) => { stdout += text; });
        const err = t_mock(process.stderr, (text) => { stderr += text; });
        try {
          const status = await runWeb2ReleaseBuildCli(argv);
          return { status, stdout, stderr };
        } finally { out(); err(); }
      };
      const qualify = async (image: { imageTar: string; imageSha256: string }, change = {}) => {
        await writePrivate(request, JSON.stringify({
          schema: "pirate.linux-web2-classic-export-request/1",
          outputDirectory: outDir,
          recordSha256: sha256(await readFile(join(outDir, RECORD))),
          imageTar: image.imageTar,
          imageSha256: image.imageSha256,
          ...change,
        }));
        return cli(["--qualify-classic-export", request]);
      };
      const pack = async (
        name: string, manifestBytes: Buffer, image: { imageTar: string; imageSha256: string },
      ) => {
        const packFile = join(fx.root, "pack.json");
        await writePrivate(packFile, JSON.stringify({
          result: outDir,
          primary: fx.config.pairedOutputs.primaryOutputDirectory,
          paired: fx.config.pairedOutputs.pairedOutputDirectory,
          output: join(fx.root, name),
          sourceHead: fx.config.build.head,
          sourceTree: fx.config.build.tree,
          manifestSha256: sha256(manifestBytes),
          receiverSha256: sha256(await readFile(join(process.cwd(), "deploy/linux", RECEIVER))),
          imageTar: image.imageTar,
          imageSha256: image.imageSha256,
        }));
        return packWeb2ReleaseShipment(packFile);
      };
      return { fx, steps, build, outDir, qualify, pack };
    }
    function t_mock(stream: NodeJS.WriteStream, sink: (text: string) => void) {
      const original = stream.write;
      stream.write = ((text: string) => { sink(String(text)); return true; }) as typeof stream.write;
      return () => { stream.write = original; };
    }
    const refused = (code: string) => ({ status: 1, stdout: "", stderr: JSON.stringify({ error: code }) + "\n" });

    it("keeps the index digest build-only until a classic export qualifies, then ships through the unchanged receiver", async (t) => {
      const s = await setup(t);
      const outcome = await s.build();
      assert.deepEqual(s.steps, ["info", "build", "image inspect", "image history", "container create", "container start", "container rm"]);
      assert.equal(outcome.oci.imageId, null);
      assert.equal(outcome.oci.qualification, "CLASSIC_EXPORT_REQUIRED");
      assert.equal(outcome.oci.buildOnlyImageDigest, INDEX_DIGEST);
      assert.equal(outcome.outputPaths.manifestFile, join(s.outDir, RECORD));
      await assert.rejects(lstat(join(s.outDir, MANIFEST)), { code: "ENOENT" });
      const record = JSON.parse(await readFile(join(s.outDir, RECORD), "utf8"));
      assert.equal(record.schema, "pirate.linux-web2-classic-export-required/1");
      assert.equal(record.manifest.oci.imageId, null);

      const image = await writeExport(join(s.fx.root, "image.tar"));
      // Neither the record nor the manifest inside it can be packed.
      for (const forged of [record, record.manifest,
        { ...record.manifest, oci: { ...record.manifest.oci, imageId: INDEX_DIGEST } }]) {
        const bytes = Buffer.from(JSON.stringify(forged));
        await writePrivate(join(s.outDir, MANIFEST), bytes);
        await assert.rejects(s.pack("early", bytes, image));
        await rm(join(s.outDir, MANIFEST));
      }

      const done = await s.qualify(image);
      assert.equal(done.status, 0, done.stderr);
      assert.deepEqual(JSON.parse(done.stdout), {
        schema: "pirate.linux-web2-classic-export-qualified/1",
        imageId: image.imageId,
        imageSha256: image.imageSha256,
        buildOnlyImageDigest: INDEX_DIGEST,
        manifestSha256: sha256(await readFile(join(s.outDir, MANIFEST))),
      });
      const manifest = JSON.parse(await readFile(join(s.outDir, MANIFEST), "utf8"));
      assert.deepEqual(manifest, { ...record.manifest, oci: {
        ...record.manifest.oci,
        qualification: "OCI_BUILD_AND_CA_SMOKE_PASSED",
        imageId: image.imageId,
        classicExport: { source: "external", imageSha256: image.imageSha256, buildOnlyImageDigest: INDEX_DIGEST },
      } });
      assert.equal((await lstat(join(s.outDir, MANIFEST))).mode & 0o777, 0o600);
      assert.deepEqual(await s.qualify(image), refused("web2_classic_export_already_qualified"));

      const shipped = await s.pack("shipment", await readFile(join(s.outDir, MANIFEST)), image);
      assert.equal(shipped.imageId, image.imageId);
      const inbox = join(s.fx.root, "shipment");
      const verified = await execFileAsync("/usr/bin/python3",
        ["-I", "-B", join(inbox, RECEIVER), "verify", inbox, shipped.shipmentSha256]);
      assert.equal(JSON.parse(verified.stdout).imageId, image.imageId);
    });

    it("refuses an export that differs from the image that was built and smoke tested", async (t) => {
      const s = await setup(t);
      await s.build();
      const at = (name: string) => join(s.fx.root, name + ".tar");
      const good = await writeExport(at("good"));
      for (const [name, change, code] of [
        ["layer", { layer: Buffer.alloc(1024, 8) }, "web2_classic_export_layers_mismatch"],
        ["user", { config: { User: "0:0" } }, "web2_classic_export_config_mismatch"],
        ["env", { config: { Env: ["PATH=/usr/bin", "NODE_OPTIONS=--inspect"] } }, "web2_classic_export_config_mismatch"],
        ["volume", { config: { Volumes: { "/data": {} } } }, "web2_classic_export_config_mismatch"],
        ["tag", { tags: ["name:tag"] }, "oci_tar_docker_manifest_invalid"],
      ] as const) {
        assert.deepEqual(await s.qualify(await writeExport(at(name), change as object)), refused(code), name);
      }
      assert.deepEqual(await s.qualify({ ...good, imageSha256: "0".repeat(64) }), refused("oci_tar_pin_mismatch"));
      assert.deepEqual(await s.qualify(good, { recordSha256: "0".repeat(64) }), refused("web2_classic_export_record_mismatch"));
      assert.deepEqual(await s.qualify(good, { extra: true }), refused("web2_classic_export_request_invalid"));
      await assert.rejects(lstat(join(s.outDir, MANIFEST)), { code: "ENOENT" });
      assert.equal((await s.qualify(good)).status, 0);
    });

    it("packs only the exact export that was qualified", async (t) => {
      const s = await setup(t);
      await s.build();
      const good = await writeExport(join(s.fx.root, "image.tar"));
      assert.equal((await s.qualify(good)).status, 0);
      const bytes = await readFile(join(s.outDir, MANIFEST));

      // Same config, so same image ID. Other layer bytes, and no index.json to make the receiver hash them.
      const dir = await mkdtemp(join(s.fx.root, "swap-"));
      await execFileAsync("/usr/bin/tar", ["-xf", good.imageTar, "-C", dir]);
      await writePrivate(join(dir, pinned(sha256(LAYER))), Buffer.alloc(1024, 9));
      const swapped = join(s.fx.root, "swapped.tar");
      await execFileAsync("/usr/bin/tar", ["--format=gnu", "-cf", swapped, "-C", dir, "manifest.json", "blobs"]);
      const padded = join(s.fx.root, "padded.tar");
      await writePrivate(padded, Buffer.concat([await readFile(good.imageTar), Buffer.alloc(512)]));
      for (const imageTar of [swapped, padded]) {
        await chmod(imageTar, 0o600);
        const other = { imageTar, imageSha256: sha256(await readFile(imageTar)) };
        await assert.rejects(s.pack("other", bytes, other), { message: "image_export_mismatch" }, imageTar);
        await assert.rejects(lstat(join(s.fx.root, "other")), { code: "ENOENT" });
      }

      // A manifest that names a classic export without a usable digest is refused too.
      const manifest = JSON.parse(bytes.toString("utf8"));
      const { imageSha256: _, ...unpinned } = manifest.oci.classicExport;
      for (const classicExport of [
        null, unpinned, ...[null, 7, "", [good.imageSha256], good.imageSha256.toUpperCase(), "0".repeat(64)]
          .map((imageSha256) => ({ ...unpinned, imageSha256 })),
      ]) {
        const forged = Buffer.from(JSON.stringify({ ...manifest, oci: { ...manifest.oci, classicExport } }));
        await writePrivate(join(s.outDir, MANIFEST), forged);
        await assert.rejects(s.pack("other", forged, good), { message: "image_export_mismatch" }, JSON.stringify(classicExport));
      }
      await writePrivate(join(s.outDir, MANIFEST), bytes);
      assert.equal((await s.pack("shipment", bytes, good)).imageId, good.imageId);
    });

    // One changed config key at a time, in the export only and then in the built image only.
    for (const [key, value] of Object.entries({
      StopTimeout: 0,
      ArgsEscaped: true,
      Hostname: "other",
      NetworkDisabled: true,
      Healthcheck: { Test: ["NONE"] },
      Shell: ["/bin/sh", "-c"],
      Volumes: { "/data": {} },
      ExposedPorts: { "80/tcp": {} },
      OnBuild: ["RUN true"],
      StopSignal: "SIGKILL",
      // Docker matches keys without regard to case, and may add settings later.
      stopTimeout: 1,
      FutureSetting: null,
    })) {
      it(`refuses an export where only ${key} differs`, async (t) => {
        const mismatch = refused("web2_classic_export_config_mismatch");
        const s = await setup(t);
        await s.build();
        const changed = await writeExport(join(s.fx.root, "changed.tar"), { config: { [key]: value } });
        assert.deepEqual(await s.qualify(changed), mismatch, "export");

        const b = await setup(t, {}, CONTAINERD_DOCKER_INFO, { Config: { ...runtime, [key]: value } });
        await b.build();
        assert.deepEqual(await b.qualify(await writeExport(join(b.fx.root, "plain.tar"))), mismatch, "built image");
        await assert.rejects(lstat(join(b.outDir, MANIFEST)), { code: "ENOENT" });
      });
    }

    // The export parser already refuses any export that is not linux/amd64, with its own code.
    for (const [key, inspectKey, value, exportCode] of [
      ["os", "Os", "windows", "oci_binding_launch_mismatch"],
      ["architecture", "Architecture", "arm64", "oci_binding_launch_mismatch"],
      ["variant", "Variant", "v3", "web2_classic_export_platform_mismatch"],
      ["os.version", "OsVersion", "10.0.20348.1", "web2_classic_export_platform_mismatch"],
      ["os.features", "OsFeatures", ["win32k"], "web2_classic_export_platform_mismatch"],
    ] as const) {
      it(`refuses an export where only ${key} differs`, async (t) => {
        const b = await setup(t, {}, CONTAINERD_DOCKER_INFO, { [inspectKey]: value });
        await b.build();
        assert.deepEqual(await b.qualify(await writeExport(join(b.fx.root, "plain.tar"))),
          refused("web2_classic_export_platform_mismatch"), "built image");
        await assert.rejects(lstat(join(b.outDir, MANIFEST)), { code: "ENOENT" });

        const s = await setup(t);
        await s.build();
        const changed = await writeExport(join(s.fx.root, "changed.tar"), { image: { [key]: value } });
        assert.deepEqual(await s.qualify(changed), refused(exportCode), "export");
      });
    }

    it("refuses platform fields that are malformed or spelled in another case", async (t) => {
      const s = await setup(t);
      await s.build();
      for (const [n, image] of [
        { variant: 3 }, { "os.features": "win32k" }, { "os.features": [1] },
        { OS: "windows" }, { Variant: "v3" }, { Config: { User: "0:0" } }, { RootFS: {} },
      ].entries()) {
        assert.deepEqual(await s.qualify(await writeExport(join(s.fx.root, `odd-${n}.tar`), { image })),
          refused("web2_classic_export_platform_mismatch"), JSON.stringify(image));
      }
    });

    it("accepts equal settings and treats absent and default values alike", async (t) => {
      const same = await setup(t, {}, CONTAINERD_DOCKER_INFO, {
        Variant: "v3", OsVersion: "", Config: { ...runtime, StopTimeout: 30, Shell: ["/bin/sh"] },
      });
      await same.build();
      const equal = await same.qualify(await writeExport(join(same.fx.root, "same.tar"), {
        image: { variant: "v3" }, config: { StopTimeout: 30, Shell: ["/bin/sh"] },
      }));
      assert.equal(equal.status, 0, equal.stderr);

      const s = await setup(t);
      await s.build();
      const defaults = await s.qualify(await writeExport(join(s.fx.root, "defaults.tar"), {
        image: { variant: "", "os.version": "", "os.features": [] },
        config: {
          Hostname: "", Domainname: "", AttachStdin: false, AttachStdout: false, AttachStderr: false,
          Tty: false, OpenStdin: false, StdinOnce: false, ArgsEscaped: false, Image: "", WorkingDir: "",
          StopSignal: "", StopTimeout: null, Healthcheck: null, Shell: [], Volumes: {}, ExposedPorts: null,
        },
      }));
      assert.equal(defaults.status, 0, defaults.stderr);
    });

    it("is refused outside a known containerd engine and never contacts Docker for a recipe", async (t) => {
      for (const [oci, info, code, steps] of [
        [{}, CLASSIC_DOCKER_INFO, "web2_release_build_oci_external_export_unneeded", ["info"]],
        [{}, { stdout: '{"Driver":"btrfs"}', stderr: "" }, "web2_release_build_oci_store_unrecognized", ["info"]],
        [{ classicExport: undefined }, CONTAINERD_DOCKER_INFO, "web2_release_build_oci_store_unsupported", ["info"]],
        [{ classicExport: true }, CONTAINERD_DOCKER_INFO, "web2_release_build_oci_classic_export_invalid", []],
        [{ mode: "recipe-only" }, CONTAINERD_DOCKER_INFO, "web2_release_build_oci_classic_export_invalid", []],
      ] as const) {
        const s = await setup(t, oci, info);
        await assert.rejects(s.build(), { message: code });
        assert.deepEqual(s.steps, steps, code);
        await assert.rejects(lstat(s.outDir), { code: "ENOENT" });
      }
    });

    it("refuses an inspection that cannot bind a later export", async (t) => {
      for (const inspect of [
        { Descriptor: undefined },
        { Descriptor: { mediaType: "application/vnd.oci.image.index.v1+json", digest: "sha256:" + "0".repeat(64) } },
        { RootFS: undefined },
        { RootFS: { Type: "layers", Layers: [] } },
        { Os: undefined },
        { Architecture: "" },
        { Variant: 2 },
        { OsFeatures: "win32k" },
      ]) {
        const s = await setup(t, {}, CONTAINERD_DOCKER_INFO, inspect);
        await assert.rejects(s.build(), { message: "web2_release_build_oci_inspect_mismatch" });
        assert(!s.steps.includes("container create"));
      }
    });
  });
});
