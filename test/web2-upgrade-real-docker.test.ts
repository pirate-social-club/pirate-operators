// One upgrade by the operator CLI with a real Docker daemon. It needs an ordinary
// account and Docker's own bridge, so it has its own CI job and no root shard.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import {
  connect as createNetConnection,
  createServer as createNetServer,
} from "node:net";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  createWalletClient,
  encodeFunctionData,
  http,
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
import {
  DOCKER_STORE_CLASSIC,
  OCI_CONFIG_MEDIA_TYPE,
  OCI_INDEX_MEDIA_TYPE,
  OCI_LAYER_TAR_MEDIA_TYPE,
  OCI_MANIFEST_MEDIA_TYPE,
  canonicalContainerConfigDigest,
  classifyDockerStoreMode,
  deriveDockerOciImageBindingFromTarFile,
  verifyDaemonImageForSpec,
  type DockerOciImageBinding,
} from "../deploy/linux/docker-image-identity.ts";
import { type NativeGraph } from "../deploy/linux/full-native-config.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  signRecord,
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
import { startManagedKeyAgent } from "../deploy/linux/managed-key-channel.ts";
import { type PublicIngress } from "../deploy/linux/public-ingress.ts";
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
  type Web2StatePreservingUpgradeOutcome,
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
} from "../packages/community/web2-native-business-binding.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../packages/community-setup/linux-web2-profile.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { Miniflare } from "miniflare";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";
import {
  DISPOSABLE_CONTAINER_SCRIPT,
  GEN1_SOURCE_HEAD,
  GEN2_SOURCE_HEAD,
  QUALIFIED_MIRROR_CID,
  execFileAsync,
  extractCookieHeader,
  generateSelfSignedTls,
  httpsCall,
  loadMigrationAndSchemaPlan,
  releaseSafeTempRoot,
  reserveDistinctLoopbackPorts,
  restoreWritable,
  runOperatorCli,
  waitForUpstreamReady,
} from "./fixtures/web2-upgrade-installation.ts";

// The base of deploy/linux/Dockerfile. The CI job reads this line and pulls it.
const IMAGE = "node@sha256:a09aabc645e86e81e23dab78e0c0f2eaa233cab4277c7188232181a1a8bd5d39";
const ACCOUNT = `${process.getuid!()}:${process.getgid!()}`;

/** One image for each release, as a release ships it: an OCI archive with plain
 * layers and the start command. Docker's containerd store accepts nothing else.
 * `take` gets the folder with inbox/image.tar while that file is there. */
async function releaseImages(
  docker: string,
  folder: string,
  argvs: string[][],
  take: (image: DockerOciImageBinding, index: number) => Promise<void>,
) {
  const blobs = join(folder, "blobs/sha256");
  await mkdir(blobs, { recursive: true, mode: 0o700 });
  const run = async (...args: string[]) => (await execFileAsync(docker, args)).stdout.trim();
  const layerFile = join(folder, "layer.tar");
  const container = await run("container", "create", "--pull=never", IMAGE);
  try {
    await run("container", "export", "--output", layerFile, container);
  } finally {
    await run("container", "rm", container);
  }
  const layer = hash(await readFile(layerFile));
  const layerSize = (await stat(layerFile)).size;
  await rename(layerFile, join(blobs, layer));
  const { Env } = JSON.parse(await run("image", "inspect", "--format", "{{json .Config}}", IMAGE)) as { Env: string[] };
  const put = async (value: unknown) => {
    const json = JSON.stringify(value);
    await writeFile(join(blobs, hash(json)), json, { mode: 0o600 });
    return { json, digest: "sha256:" + hash(json), size: Buffer.byteLength(json) };
  };
  await writeFile(join(folder, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }), { mode: 0o600 });
  const images: DockerOciImageBinding[] = [];
  for (const [index, argv] of argvs.entries()) {
    const config = await put({
      architecture: "amd64",
      os: "linux",
      config: { User: ACCOUNT, Env, Entrypoint: argv.slice(0, 1), Cmd: argv.slice(1) },
      rootfs: { type: "layers", diff_ids: ["sha256:" + layer] },
    });
    const manifest = await put({
      schemaVersion: 2,
      mediaType: OCI_MANIFEST_MEDIA_TYPE,
      config: { mediaType: OCI_CONFIG_MEDIA_TYPE, digest: config.digest, size: config.size },
      layers: [{ mediaType: OCI_LAYER_TAR_MEDIA_TYPE, digest: "sha256:" + layer, size: layerSize }],
    });
    await writeFile(join(folder, "index.json"), JSON.stringify({
      schemaVersion: 2,
      mediaType: OCI_INDEX_MEDIA_TYPE,
      manifests: [{ mediaType: OCI_MANIFEST_MEDIA_TYPE, digest: manifest.digest, size: manifest.size }],
    }), { mode: 0o600 });
    const blob = (digest: string) => "blobs/sha256/" + digest.replace("sha256:", "");
    await writeFile(join(folder, "manifest.json"), JSON.stringify([
      { Config: blob(config.digest), RepoTags: null, Layers: [blob(layer)] },
    ]), { mode: 0o600 });
    const archive = join(folder, "inbox/image.tar");
    await mkdir(dirname(archive), { recursive: true, mode: 0o700 });
    await execFileAsync("tar", ["--format=ustar", "-cf", archive, "-C", folder, "oci-layout", "index.json", "manifest.json",
      blob(config.digest), blob(manifest.digest), blob(layer)]);
    await chmod(archive, 0o600);
    const image = await deriveDockerOciImageBindingFromTarFile(archive, config.digest);
    await take(image, index);
    images.push(image);
  }
  await rm(folder, { recursive: true });
  return images;
}

test("real local Docker daemon executes operator CLI upgrade with daemon-effective Config preflight, SIGTERM ExitCode 0, launcher initialize, and full cold restart", async (t) => {
  const realDockerBin = "/usr/bin/docker";
  const realDockerSock = "/run/docker.sock";
  let realDaemonId = "";
  // CI must run this test. Elsewhere it needs what an ordinary computer may not have.
  const unavailable = (reason: string) => {
    assert(!process.env.CI && !process.env.TEST_SHARD, reason);
    t.skip(reason);
  };
  if (process.getuid!() === 0)
    return unavailable("the container may not run as root, so this test needs an ordinary account");
  try {
    realDaemonId = (
      await execFileAsync(realDockerBin, ["info", "--format", "{{.ID}}"])
    ).stdout.trim();
    await execFileAsync(realDockerBin, ["image", "inspect", IMAGE]);
  } catch {
    return unavailable(`no local Docker daemon, or no image: docker pull ${IMAGE}`);
  }
  assert(realDaemonId.length > 0);
  const storeMode = classifyDockerStoreMode(JSON.parse(
    (await execFileAsync(realDockerBin, ["info", "--format", "{{json .}}"])).stdout,
  ));
  t.diagnostic(`image store: ${storeMode}`);
  // The CI job names the store that it has set.
  assert.equal(storeMode, process.env.PIRATE_TEST_DOCKER_STORE ?? storeMode);
  const realDockerSha256 = hash(await readFile(realDockerBin));

  const baseTmp = await releaseSafeTempRoot();
  // The containers have their own /tmp. Docker would make root's folders in it.
  if (`${baseTmp}/`.startsWith("/tmp/"))
    return unavailable("this test needs a TMPDIR outside /tmp");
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
  const [upstreamPort, bridgeRelayPort, ingressHttpPort, ingressHttpsPort] =
    await reserveDistinctLoopbackPorts(4);
  const upstreamServerName = "pirate-app.internal";
  const gen1ContainerName = `pirate-real-gen1-${suffix}`;
  const gen2ContainerName = `pirate-real-gen2-${suffix}`;
  const networkName = gen1ContainerName;  // As the setup names it.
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
    "--label",
    `io.pirate.installation=${installationId}`,
    networkName,
  ]);
  const images: string[] = [];
  t.after(async () => {
    for (const cname of [gen1ContainerName, gen2ContainerName]) {
      await execFileAsync(realDockerBin, ["container", "rm", "-f", cname]).catch(
        () => {},
      );
    }
    for (const image of images)
      await execFileAsync(realDockerBin, ["image", "rm", image]).catch(() => {});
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
    plan: join(root, "plans"),  // The setup measures with this name.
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
    imageId: string,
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
        imageId,
      },
      trust,
      signingKey,
    );
  };

  const launch = (releaseRoot: string) => [
    join(releaseRoot, "toolchain/node"),
    join(releaseRoot, "full-launch.mjs"),
    join(dirs.plan, "web2-launch.json"),
  ];
  const containerd = storeMode !== DOCKER_STORE_CLASSIC;
  // The first release comes with the setup, the second with community-upgrade. A run
  // that was interrupted after these steps does them again.
  const twice = async <T>(fixture: string, input: object) => {
    const run = async () => {
      const child = execFileAsync("python3", ["-I", "-B", `test/fixtures/${fixture}`]);
      child.child.stdin!.end(JSON.stringify(input));
      return JSON.parse((await child).stdout) as T;
    };
    const first = await run();
    assert.deepEqual(await run(), first);
    return first;
  };
  let measured: Record<string, unknown> | undefined;
  const [gen1Image, gen2Image] = await releaseImages(
    realDockerBin,
    join(root, "images"),
    [launch(dirs.gen1Release), launch(dirs.gen2Release)],
    async (image, index) => {
      const daemonImage = containerd ? image.manifestDigest : image.configDigest;
      images.push(daemonImage);
      await assert.rejects(execFileAsync(realDockerBin, ["image", "inspect", daemonImage]));
      const common = { work: join(root, "images"), node: process.execPath, imageId: image.configDigest };
      if (index === 0) {
        const setup = await twice<{
          store: string; image: string; record: string | null; folders: string[];
          measure: { network: string; config: Record<string, unknown> };
        }>("web2-setup-image-steps.py", {
          ...common,
          installationId,
          name: gen1ContainerName,
          port: upstreamPort,
          release: dirs.gen1Release,
          state: root,
          launch: { User: image.user, Entrypoint: image.entrypoint, Cmd: image.cmd },
        });
        assert.deepEqual(
          [setup.store, setup.image, setup.record, setup.measure.network, setup.folders.length],
          [storeMode, daemonImage, containerd ? image.manifestDigest : null, networkId, containerd ? 2 : 1],
        );
        measured = setup.measure.config;
        return;
      }
      const upgrade = await twice<{
        image: { daemonImage: string; containerd: boolean };
        bind: { needed?: boolean; manifestDigest?: string };
      }>("web2-upgrade-image-steps.py", {
        ...common,
        resourceDirectory: dirs.resources,
        derivedManifest: image.manifestDigest,
        tarSha256: hash(await readFile(join(common.work, "inbox/image.tar"))),
      });
      assert.deepEqual([upgrade.image.daemonImage, upgrade.image.containerd], [daemonImage, containerd]);
      if (containerd) assert.equal(upgrade.bind.manifestDigest, image.manifestDigest);
      else assert.deepEqual(upgrade.bind, { needed: false });
    },
  );
  assert(gen1Image && gen2Image);

  const gen1Bootstrap = await buildDockerReleaseTree(
    dirs.gen1Release,
    GEN1_SOURCE_HEAD,
    "1".repeat(40),
    gen1MigrationPlan,
    "docker-gen1",
    gen1Image.configDigest,
  );
  const gen2Bootstrap = await buildDockerReleaseTree(
    dirs.gen2Release,
    GEN2_SOURCE_HEAD,
    "2".repeat(40),
    gen2MigrationPlan,
    "docker-gen2",
    gen2Image.configDigest,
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
    image: DockerOciImageBinding,
  ): Promise<string> => {
    const daemonImageId = storeMode === DOCKER_STORE_CLASSIC ? image.configDigest : image.manifestDigest;
    const identity = verifyDaemonImageForSpec({
      storeMode,
      canonicalImageId: image.configDigest,
      binding: image,
      daemonImage: JSON.parse(
        (await execFileAsync(realDockerBin, ["image", "inspect", daemonImageId])).stdout,
      )[0],
      expectedLaunch: { user: ACCOUNT, argv },
    });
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
        ACCOUNT,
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
        identity.daemonImageId,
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
      return canonicalContainerConfigDigest(inspected.Config, identity);
    } finally {
      await execFileAsync(realDockerBin, ["container", "rm", probeId]).catch(
        () => {},
      );
    }
  };

  const makeRealDockerSpec = async (
    releaseRoot: string,
    containerName: string,
    image: DockerOciImageBinding,
  ): Promise<InstalledContainer> => {
    const argv = launch(releaseRoot);
    const configurationDigest = await probeRealDockerConfigDigest(
      containerName,
      argv,
      image,
    );
    return {
      key: "application",
      name: containerName,
      imageId: image.configDigest,
      configurationDigest,
      ingress: true,
      user: ACCOUNT,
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

  // As web2-host-compose.ts puts the setup's measurement into the policy.
  const gen1Spec: InstalledContainer = {
    ...(await makeRealDockerSpec(dirs.gen1Release, gen1ContainerName, gen1Image)),
    configurationDigest: canonicalDigest({ ...measured, Image: gen1Image.configDigest }),
  };
  const gen2Spec = await makeRealDockerSpec(dirs.gen2Release, gen2ContainerName, gen2Image);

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
