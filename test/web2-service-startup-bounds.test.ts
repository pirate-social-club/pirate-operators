import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { registerHooks } from "node:module";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  createPublicClient,
  http,
  keccak256,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import type { PairedOperatorRuntime } from "../deploy/linux/bootstrap-local-target.ts";
import {
  canonicalDigest,
  signRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type {
  InstalledArtifactVerificationScope,
  Web2BootstrapRelease,
} from "../deploy/linux/installed-release.ts";
import type { InstalledContainer } from "../deploy/linux/local-target-controller.ts";
import type { PublicIngress } from "../deploy/linux/public-ingress.ts";
import {
  web2TargetDigest,
  type Web2RuntimeBindingInputs,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import { sharedLeaf } from "./fixtures/shared-ingress.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import {
  createWeb2BootstrapInstallation,
  type Web2BootstrapInputs,
  type Web2LocalInstallationConfiguration,
} from "../deploy/linux/web2-service.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
  type LinuxWeb2Installation,
} from "../packages/community-setup/linux-web2-profile.ts";
import { canonical, hashText } from "../packages/community/common.ts";
import { directoryV3Runtime } from "../packages/community/generated/directory-v3.ts";
import {
  enrollmentDocument,
  enrollmentTypedData,
  parseEnrollment,
  planDocument,
} from "../packages/community/hosted-enrollment.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import type { Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import {
  directoryV3Build,
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  installationReadbackTypedData,
  type Web2InstallationReadbackProof,
} from "../packages/community/web2-installation-readback.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { leaseDistinctLoopbackPorts } from "./fixtures/distinct-loopback-ports.ts";
import { web2Controller, web2Publisher } from "./fixtures/web2-first-song-chain.ts";

const execute = promisify(execFile);
const sha = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

const registrarAddress = ("0x" + "70".repeat(20)) as Address;
const directoryAddress = ("0x" + "11".repeat(20)) as Address;
const postsAddress = ("0x" + "22".repeat(20)) as Address;
const postsRuntimeCode = "0x60016000526001601ff3" as Hex;
const postsRuntimeCodeHash = keccak256(postsRuntimeCode);
const directoryRuntimeCode = directoryV3Runtime;

const BACKEND_REGISTRY_KEY = "__pirateStartupBoundsBackends";

function backendRegistry(): Map<string, (backendFile: string) => Promise<Web2BootstrapInputs>> {
  const g = globalThis as Record<string, unknown>;
  let map = g[BACKEND_REGISTRY_KEY] as
    | Map<string, (backendFile: string) => Promise<Web2BootstrapInputs>>
    | undefined;
  if (!map) {
    map = new Map();
    g[BACKEND_REGISTRY_KEY] = map;
  }
  return map;
}

interface VerificationEvent {
  phase: "start" | "end";
  outcome?: "verified" | "refused";
  elapsedMs?: number;
  filesVerified?: number;
  artifactDigest: string;
}

function captureVerificationEvents() {
  const events: VerificationEvent[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg === "string" && arg.includes('"installed-artifact-verification"')) {
        try {
          const parsed = JSON.parse(arg) as Record<string, unknown>;
          if (parsed.event === "installed-artifact-verification") {
            events.push({
              phase: parsed.phase as "start" | "end",
              ...(parsed.outcome
                ? { outcome: parsed.outcome as "verified" | "refused" }
                : {}),
              ...(typeof parsed.elapsedMs === "number"
                ? { elapsedMs: parsed.elapsedMs }
                : {}),
              ...(typeof parsed.filesVerified === "number"
                ? { filesVerified: parsed.filesVerified }
                : {}),
              artifactDigest: String(parsed.artifactDigest ?? ""),
            });
          }
        } catch {
          // Ignore non-JSON stderr output.
        }
      }
    }
    return originalError.apply(console, args);
  };
  return {
    count(phase: "start" | "end" = "end") {
      return events.filter((e) => e.phase === phase).length;
    },
    reset() {
      events.length = 0;
    },
    restore() {
      console.error = originalError;
    },
  };
}

async function setTreeModes(root: string, mode: number) {
  await chmod(root, mode);
  for (const row of await readdir(root, { withFileTypes: true })) {
    if (row.isDirectory()) await setTreeModes(join(root, row.name), mode);
  }
}

async function createSelfSignedCert(dir: string, name: string) {
  const keyPath = join(dir, `${name}.key`);
  const certPath = join(dir, `${name}.pem`);
  await execute(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:upstream.test,DNS:community.test",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { timeout: 10000, maxBuffer: 65536 },
  );
  return {
    keyPath,
    certPath,
    key: await readFile(keyPath),
    cert: await readFile(certPath),
  };
}

async function startFixtureRpcServer() {
  let blockQueries = 0;
  const blockTimestamp = Math.floor(Date.now() / 1000) - 5;
  const blockNumberHex = "0x100";
  const blockHash = ("0x" + "ab".repeat(32)) as Hex;
  const server = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      const payload = JSON.parse(body) as
        | { id: number; method: string; params?: unknown[] }
        | Array<{ id: number; method: string; params?: unknown[] }>;
      const handleOne = (rpc: { id: number; method: string; params?: unknown[] }) => {
        if (rpc.method === "eth_chainId") {
          return { jsonrpc: "2.0", id: rpc.id, result: "0x18c7" };
        }
        if (rpc.method === "eth_getBlockByNumber") {
          blockQueries++;
          return {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              number: blockNumberHex,
              hash: blockHash,
              parentHash: "0x" + "cd".repeat(32),
              timestamp: "0x" + blockTimestamp.toString(16),
              nonce: "0x0000000000000000",
              sha3Uncles: "0x" + "00".repeat(32),
              logsBloom: "0x" + "00".repeat(256),
              transactionsRoot: "0x" + "00".repeat(32),
              stateRoot: "0x" + "00".repeat(32),
              receiptsRoot: "0x" + "00".repeat(32),
              miner: "0x" + "00".repeat(20),
              difficulty: "0x0",
              totalDifficulty: "0x0",
              extraData: "0x",
              size: "0x100",
              gasLimit: "0x1c9c380",
              gasUsed: "0x0",
              transactions: [],
              uncles: [],
            },
          };
        }
        if (rpc.method === "eth_getCode") {
          const target = String(rpc.params?.[0] ?? "").toLowerCase();
          if (target === postsAddress.toLowerCase()) {
            return { jsonrpc: "2.0", id: rpc.id, result: postsRuntimeCode };
          }
          if (target === directoryAddress.toLowerCase()) {
            return { jsonrpc: "2.0", id: rpc.id, result: directoryRuntimeCode };
          }
          return { jsonrpc: "2.0", id: rpc.id, result: "0x" };
        }
        if (rpc.method === "eth_getLogs") {
          return { jsonrpc: "2.0", id: rpc.id, result: [] };
        }
        if (rpc.method === "eth_call") {
          const call = rpc.params?.[0] as { to?: string; data?: string } | undefined;
          const data = String(call?.data ?? "");
          if (data.startsWith("0xf55cafcb")) {
            return {
              jsonrpc: "2.0",
              id: rpc.id,
              error: {
                code: 3,
                message: "execution reverted",
                data: toFunctionSelector("UnknownCommunity()"),
              },
            };
          }
          if (!call?.to) {
            return { jsonrpc: "2.0", id: rpc.id, result: "0x01" };
          }
          return { jsonrpc: "2.0", id: rpc.id, result: "0x" + "00".repeat(32 * 10) };
        }
        return {
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32601, message: `unsupported:${rpc.method}` },
        };
      };
      const response = Array.isArray(payload)
        ? payload.map(handleOne)
        : handleOne(payload);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(response));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    blockQueries: () => blockQueries,
    resetCount: () => {
      blockQueries = 0;
    },
    close: () =>
      new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function createWeb2ReleaseFixture(options: {
  extraFiles?: number;
  stateBase: string;
  listenAddress: string;
  tlsKeyFile: string;
  tlsCertFile: string;
}) {
  const tempRoot = process.env.TMPDIR;
  assert(tempRoot, "TMPDIR must be set");
  const root = await realpath(
    await mkdtemp(join(tempRoot, "pirate-svc-bounds-rel-")),
  );
  const files: Record<string, string> = {};
  const sourceHashes: Record<string, string> = {};
  const put = async (rel: string, body: string, mode = 0o444) => {
    await mkdir(dirname(join(root, rel)), { recursive: true, mode: 0o700 });
    await writeFile(join(root, rel), body, { flag: "wx", mode });
    files[rel] = sha(body);
  };
  for (const rel of [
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
    "full-launch.mjs",
    "workerd.capnp",
    "migration-plan.json",
    "wizard/index.html",
  ]) {
    await put(rel, `// INERT FIXTURE: ${rel}\n`);
  }
  await put("workerd", "#!/bin/sh\nexit 0\n", 0o555);
  for (const rel of [
    "backend.ts",
    "deploy/linux/local-install-main.ts",
    "deploy/linux/local-installation.ts",
    "deploy/linux/web2-local-installation.ts",
    "deploy/linux/web2-launch.ts",
    "deploy/linux/web2-service.ts",
    "deploy/linux/web2-runtime-binding.ts",
    "packages/community/web2-native-business-binding.ts",
    "services/community-application.ts",
    "services/linux-community.ts",
  ]) {
    const body = `// INERT AUTHORED FIXTURE: ${rel}\n`;
    await put("source/" + rel, body, rel === "backend.ts" ? 0o400 : 0o444);
    sourceHashes[rel] = sha(body);
  }
  const sourcePackage = '{"type":"module"}\n';
  await put("source/package.json", sourcePackage);
  sourceHashes["package.json"] = sha(sourcePackage);
  await put("toolchain/node", "INERT NODE FIXTURE\n", 0o555);
  await put(
    "toolchain/node_modules/tsx/package.json",
    '{"name":"tsx","version":"4.20.6"}\n',
  );
  await put(
    "toolchain/node_modules/tsx/dist/loader.mjs",
    "// INERT LOADER FIXTURE\n",
  );
  const extraFiles = options.extraFiles ?? 120;
  for (let i = 0; i < extraFiles; i++) {
    await put(
      `toolchain/node_modules/inert-fixture/file-${String(i).padStart(4, "0")}.js`,
      `export const index = ${i};\n` + "x".repeat(512) + "\n",
    );
  }

  const scope = "a".repeat(64);
  const bootstrap: Web2BootstrapRelease = {
    schema: "pirate.linux-web2-bootstrap-release/1",
    sourceHead: "1".repeat(40),
    sourceTree: "2".repeat(40),
    root,
    sourceRoot: join(root, "source"),
    execution: {
      node: "toolchain/node",
      nodeSha256: files["toolchain/node"]!,
      nodeVersion: "v24.18.1",
      loader: "toolchain/node_modules/tsx/dist/loader.mjs",
      tsxVersion: "4.20.6",
      backend: "source/backend.ts",
    },
    files,
    sourceHashes,
    artifactDigest: "0x" + canonicalDigest(files),
    sourceDigest: "0x" + canonicalDigest(sourceHashes),
    imageId: "sha256:" + "3".repeat(64),
  };
  const baseGraph = {
    installationId: "fixture-web2-startup-inst",
    durableScope: scope,
    releaseRoot: root,
    schemaPath: join(root, "workerd.capnp"),
    stateRoots: Object.fromEntries(
      ["database", "objects", "jobs", "scheduler", "configuration", "readiness"].map(
        (k) => [k, join(options.stateBase, k)],
      ),
    ),
    socket: "/run/fixture-web2/control.sock",
    applicationBindings: [],
    actors: [],
    requiredRoles: [
      "application",
      "database",
      "objects",
      "jobs",
      "scheduler",
      "assets",
    ],
    queueConfiguration: { scope },
    maintenanceConfiguration: { scope },
    allowedOrigins: [],
    secretBindings: [],
    listenAddress: options.listenAddress,
    tls: {
      keyFile: options.tlsKeyFile,
      certificateFile: options.tlsCertFile,
    },
    migrationPlanFile: join(root, "migration-plan.json"),
    probePlanFile: "/run/fixture-web2/probe.json",
    readbackKeyFile: "/run/fixture-web2/readback.key",
  };
  const keys = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId: "public-test-issuer",
    spki: keys.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64"),
  };
  const pkcs8 = keys.privateKey.export({ format: "der", type: "pkcs8" });
  const sign = <T>(body: T): SignedRecord<T> => signRecord(body, trust, pkcs8);
  const bootstrapRecord = sign(bootstrap);
  await setTreeModes(root, 0o555);

  return {
    root,
    bootstrap,
    baseGraph,
    trust,
    sign,
    bootstrapRecord,
    async tamperFile(rel = "wizard/index.html", content = "TAMPERED\n") {
      const target = join(root, rel);
      await chmod(target, 0o600);
      await writeFile(target, content);
      await chmod(target, 0o444);
    },
    async close() {
      pkcs8.fill(0);
      await setTreeModes(root, 0o700);
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function createAuthorizedWeb2Draft(origin: string, rpcUrl: string) {
  const communityKey = ("0x" + "44".repeat(32)) as Hex;
  const communityId = directoryInstanceId(6343, communityKey);
  const installationId = ("0x" + "55".repeat(32)) as Hex;
  const profile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: 6343,
    directory: directoryAddress,
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "a".repeat(40),
    deploymentBlock: 1n,
    communityId,
    communityKey,
    installationId,
  });
  const configuration: Web2CommunityConfig = {
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: directoryAddress,
    communityId,
    communityKey,
    installationId,
    configurationRevision: 1,
    postsContract: postsAddress,
    controller: web2Controller.address.toLowerCase() as Address,
    publisher: web2Publisher.address.toLowerCase() as Address,
    operatorPayments: ("0x" + "33".repeat(20)) as Address,
    learningRecords: zeroAddress,
    app: {
      label: "Fixture Community",
      origin,
    },
    feed: {
      endpoint: `${origin}/api/feed`,
      signingKeyId: "fixture-key-1",
    },
    policies: {
      admission: {
        version: UNREGISTERED_OWNER_POLICY_VERSION,
        sha256: UNREGISTERED_OWNER_POLICY_HASH,
      },
      moderationSigner: ("0x" + "55".repeat(20)) as Address,
    },
    publisherRevocations: [],
  };
  const configurationUri =
    "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  const parsedProfile = parseWeb2ProfileDocument(profile);
  const plan = prepareWeb2Registration(
    parsedProfile,
    configuration,
    configurationUri,
    registrarAddress,
    1n,
  );
  const enrollmentId = hashText(`fixture-startup-enrollment:${origin}`);
  const enrollment = parseEnrollment({
    schema: "pirate.hosted-enrollment/1",
    id: enrollmentId,
    inviteId: null,
    allowanceId: null,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    policyHash: hashText("fixture-policy"),
    noticeSha256: hashText("fixture-notice"),
    plan: planDocument(plan),
  });
  const controllerSignature = await web2Controller.signTypedData(
    enrollmentTypedData(enrollment),
  );
  const draft: LinuxWeb2Draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: "Fixture Community",
    origin,
    configuration,
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId,
      communityId,
      installationId,
      profile,
      configurationUri,
      operations: [],
    },
    authorization: {
      enrollment: enrollmentDocument(enrollment),
      controllerSignature,
    },
    deployment: {
      schema: "pirate.community-deployment/2",
      origin,
      name: "Fixture Community",
      planId: enrollmentId.slice(2),
      postingPeriod: "86400",
      rpcUrl,
      ipfsGateways: ["http://127.0.0.1:9"],
      managedOrigin: "https://managed.pirate.test",
      directoryProfile: profile,
      posts: {
        address: postsAddress,
        deploymentBlock: "1",
        runtimeCodeHash: postsRuntimeCodeHash,
      },
      freshness: { maxSafeBlockAgeSeconds: "600" },
    },
  });
  return { draft, configuration };
}

/** With `shared`, the pinned real Caddy serves a named site beside a redirect. */
async function createServiceHarness(t: TestContext, shared?: { hnsHostname: string }) {
  const rpc = await startFixtureRpcServer();
  t.after(rpc.close);

  const tempRoot = process.env.TMPDIR;
  assert(tempRoot, "TMPDIR must be set");
  const sandbox = await realpath(
    await mkdtemp(join(tempRoot, "pirate-svc-bounds-")),
  );
  await chmod(sandbox, 0o700);
  const runParent = process.env.PIRATE_TEST_RUN_PARENT;
  const socketDir =
    typeof runParent === "string" && runParent.startsWith("/run/")
      ? await realpath(await mkdtemp(join(runParent, "pw2-svc-")))
      : sandbox;
  if (socketDir !== sandbox) await chmod(socketDir, 0o700);
  t.after(async () => {
    if (socketDir !== sandbox) {
      await rm(socketDir, { recursive: true, force: true });
    }
    await rm(sandbox, { recursive: true, force: true });
  });

  const stateBase = join(sandbox, "state");
  const bindingDir = join(stateBase, "configuration");
  const wizardDir = join(sandbox, "wizard");
  const pairingNonceDir = join(sandbox, "pairing-nonces");
  const controlDir = join(sandbox, "control");
  const admissionDir = join(sandbox, "admission");
  const maintenanceDir = join(sandbox, "maintenance");
  const runtimeParent = runParent ?? process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid!()}`;
  const nativeRuntimeDir = await mkdtemp(join(runtimeParent, "pw2-native-"));
  t.after(() => rm(nativeRuntimeDir, { recursive: true, force: true }));
  const ingressDataDir = join(sandbox, "ingress-data");
  const ingressConfigDir = join(sandbox, "ingress-config");
  const dockerConfigDir = join(sandbox, "docker-config");
  const resourceDir = join(sandbox, "resources");
  const outputDir = join(sandbox, "output");
  const homeDir = join(sandbox, "home");

  for (const dir of [
    stateBase,
    bindingDir,
    wizardDir,
    pairingNonceDir,
    controlDir,
    admissionDir,
    maintenanceDir,
    ingressDataDir,
    join(ingressDataDir, "pki", "authorities", "local"),
    ingressConfigDir,
    dockerConfigDir,
    resourceDir,
    outputDir,
    homeDir,
    join(stateBase, "database"),
    join(stateBase, "objects"),
    join(stateBase, "jobs"),
    join(stateBase, "scheduler"),
    join(stateBase, "readiness"),
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  // Drawn together, so no two are the same: the ingress refuses equal ports.
  // Reserved until the test ends: the servers start seconds later.
  const leasedPorts = await leaseDistinctLoopbackPorts(5);
  t.after(() => leasedPorts.release());
  const [upstreamPort, publicHttpsPort, publicHttpPort, frontPort, innerPort] =
    leasedPorts.ports as [number, number, number, number, number];
  const origin = `https://${shared ? "community.test" : "127.0.0.1"}:${publicHttpsPort}`;

  const cert = await createSelfSignedCert(sandbox, "tls");
  const siteRootFile = join(ingressDataDir, "pki", "authorities", "local", "root.crt");
  // The real Caddy makes its own local authority.
  if (!shared) await writeFile(siteRootFile, cert.cert, { mode: 0o600 });
  let hnsRedirect: Awaited<ReturnType<typeof sharedLeaf>> | undefined;
  if (shared) {
    const leafRoot = await realpath(await mkdtemp(join(tempRoot, "pirate-svc-leaf-")));
    t.after(() => rm(leafRoot, { recursive: true, force: true }));
    hnsRedirect = await sharedLeaf(leafRoot, "DNS:" + shared.hnsHostname, shared.hnsHostname);
  }

  const { draft, configuration } = await createAuthorizedWeb2Draft(origin, rpc.url);

  let upstreamRequests = 0;
  let activePlanMeta: {
    planId: string;
    generation: number;
    durableScope: string;
    releaseArtifactDigest: Hex;
    releaseSourceDigest: Hex;
    targetDigest: string;
    hostFingerprint: string;
  } | null = null;

  const handleReadback = async (req: IncomingMessage, res: ServerResponse) => {
    upstreamRequests++;
    const parsed = new URL(req.url ?? "/", "https://127.0.0.1");
    assert(activePlanMeta, "activePlanMeta must be set before readback");
    const nonce = parsed.searchParams.get("nonce") as Hex;
    const message: Omit<Web2InstallationReadbackProof, "schema" | "signature"> = {
      enrollmentId: draft.enrollment.enrollmentId,
      communityId: configuration.communityId,
      installationId: configuration.installationId,
      nonce,
      generation: activePlanMeta.generation,
      planId: activePlanMeta.planId,
      durableScope: activePlanMeta.durableScope,
      releaseArtifactDigest: activePlanMeta.releaseArtifactDigest,
      releaseSourceDigest: activePlanMeta.releaseSourceDigest,
      targetDigest: activePlanMeta.targetDigest,
      hostFingerprint: activePlanMeta.hostFingerprint,
      originHash: hashText(configuration.app.origin),
      configurationDigest: hashText(canonical(configuration)),
      publisher: configuration.publisher,
    };
    const signature = await web2Publisher.signTypedData(
      installationReadbackTypedData(configuration, message),
    );
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        schema: "pirate.web2-installation-readback-response/1",
        configuration,
        proof: {
          schema: "pirate.web2-installation-readback/1",
          ...message,
          signature,
        },
      }),
    );
  };

  const upstreamServer = createHttpsServer(
    { key: cert.key, cert: cert.cert },
    (req, res) => void handleReadback(req, res),
  );
  upstreamServer.listen(upstreamPort, "127.0.0.1");
  await once(upstreamServer, "listening");
  t.after(
    () => new Promise<void>((resolve) => upstreamServer.close(() => resolve())),
  );

  const fakeCaddyPath = join(sandbox, "fake-caddy.mjs");
  await writeFile(
    fakeCaddyPath,
    `#!${process.execPath}
import { readFileSync } from "node:fs";
import { createServer, request } from "node:https";

const key = readFileSync(${JSON.stringify(cert.keyPath)});
const cert = readFileSync(${JSON.stringify(cert.certPath)});
const server = createServer({ key, cert }, (req, res) => {
  const upstreamReq = request(
    {
      hostname: "127.0.0.1",
      port: ${upstreamPort},
      path: req.url,
      method: req.method,
      ca: cert,
      servername: "upstream.test",
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstreamReq.on("error", () => {
    res.writeHead(502);
    res.end();
  });
  req.pipe(upstreamReq);
});
server.listen(${publicHttpsPort}, "127.0.0.1");
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`,
    { mode: 0o700 },
  );
  assert(!shared || process.env.PIRATE_CADDY_BINARY, "pinned_Caddy_required");
  const fakeCaddyResolved = await realpath(shared ? process.env.PIRATE_CADDY_BINARY! : fakeCaddyPath);
  const fakeCaddySha256 = sha(await readFile(fakeCaddyResolved));

  const releaseFixture = await createWeb2ReleaseFixture({
    extraFiles: 120,
    stateBase,
    listenAddress: `127.0.0.1:${upstreamPort}`,
    tlsKeyFile: cert.keyPath,
    tlsCertFile: cert.certPath,
  });
  t.after(releaseFixture.close);

  const daemonId = "fixture-svc-startup-daemon";
  const dockerSocketPath = join(socketDir, "docker.sock");
  const dockerSocketServer = createNetServer();
  await new Promise<void>((resolve, reject) => {
    dockerSocketServer.once("error", reject);
    dockerSocketServer.listen(dockerSocketPath, () => resolve());
  });
  t.after(
    () =>
      new Promise<void>((resolve) =>
        dockerSocketServer.close(() => resolve()),
      ),
  );

  const installationId = releaseFixture.baseGraph.installationId;
  const containerKey = "community";
  const containerName = "pirate-fixture-svc-community";
  const nativeLaunchFile = join(bindingDir, "web2-launch.json");
  const containerArgv = [
    join(releaseFixture.root, releaseFixture.bootstrap.execution.node),
    join(releaseFixture.root, "full-launch.mjs"),
    nativeLaunchFile,
  ];
  const containerMounts = [
    { source: releaseFixture.root, target: releaseFixture.root, readOnly: true },
    { source: stateBase, target: stateBase, readOnly: false },
    { source: nativeRuntimeDir, target: nativeRuntimeDir, readOnly: false },
  ];
  const configObj = {
    Labels: {
      "io.pirate.installation": installationId,
      "io.pirate.resource": containerKey,
    },
    Image: releaseFixture.bootstrap.imageId,
    Entrypoint: [containerArgv[0]],
    Cmd: containerArgv.slice(1),
  };
  const containerSpec: InstalledContainer = {
    key: containerKey,
    name: containerName,
    imageId: releaseFixture.bootstrap.imageId,
    argv: containerArgv,
    configurationDigest: canonicalDigest(configObj),
    ingress: true,
    user: "1000:1000",
    roles: releaseFixture.baseGraph.requiredRoles,
    network: "a".repeat(64),
    ports: [{ ip: "127.0.0.1", host: upstreamPort, container: upstreamPort }],
    mounts: containerMounts,
  };

  const dockerStatePath = join(sandbox, "docker-state.json");
  const containerId = sha(`container:${installationId}:${containerKey}`);
  await writeFile(
    dockerStatePath,
    JSON.stringify({
      created: false,
      containerId,
      running: false,
      pid: 0,
      startedAt: "",
      exitCode: 0,
      startCount: 0,
    }) + "\n",
    { mode: 0o600 },
  );

  const fakeDockerPath = join(sandbox, "fake-docker.mjs");
  await writeFile(
    fakeDockerPath,
    `#!${process.execPath}
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";

const STATE = ${JSON.stringify(dockerStatePath)};
const SPEC = ${JSON.stringify({
      name: containerSpec.name,
      imageId: containerSpec.imageId,
      network: containerSpec.network,
      mounts: containerSpec.mounts,
      configObj,
      daemonId,
    })};
const args = process.argv.slice(2);
let i = 0;
while (i < args.length && (args[i] === "--host" || args[i] === "--config")) i += 2;
const cmd = args.slice(i);
const load = () => JSON.parse(readFileSync(STATE, "utf8"));
// Written beside it and renamed, so nobody reads half a file.
const save = (s) => {
  const next = STATE + "." + process.pid;
  writeFileSync(next, JSON.stringify(s) + "\\n", { mode: 0o600 });
  renameSync(next, STATE);
};
const isAlive = (pid) => {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};

if (cmd[0] === "info") {
  process.stdout.write(JSON.stringify({
    ID: SPEC.daemonId,
    Name: hostname(),
    OSType: "linux",
    Architecture: "x86_64",
    ServerVersion: "27.0.0-fixture",
    KernelVersion: "6.8.0-fixture",
    Driver: "overlay2",
    CgroupVersion: "2",
  }));
} else if (cmd[0] === "network" && cmd[1] === "inspect") {
  process.stdout.write(JSON.stringify([{ Id: SPEC.network, Driver: "bridge", Scope: "local" }]));
} else if (cmd[0] === "container" && cmd[1] === "ls") {
  const s = load();
  if (s.created) process.stdout.write(s.containerId + "\\n");
} else if (cmd[0] === "container" && cmd[1] === "create") {
  const s = load();
  s.created = true;
  s.running = false;
  s.pid = 0;
  save(s);
  process.stdout.write(s.containerId + "\\n");
} else if (cmd[0] === "inspect") {
  const s = load();
  const alive = s.running && isAlive(s.pid);
  if (s.running && !alive) { s.running = false; s.pid = 0; save(s); }
  const row = {
    Id: s.containerId,
    Name: "/" + SPEC.name,
    Mounts: SPEC.mounts.map((m) => ({ Source: m.source, Destination: m.target, RW: !m.readOnly })),
    Image: SPEC.imageId,
    Config: SPEC.configObj,
    HostConfig: {
      Privileged: false,
      ReadonlyRootfs: true,
      PidMode: "",
      RestartPolicy: { Name: "no" },
      CapDrop: ["ALL"],
    },
    State: {
      Status: alive ? "running" : s.startCount > 0 ? "exited" : "created",
      Running: alive,
      Paused: false,
      Restarting: false,
      Dead: false,
      Pid: alive ? s.pid : 0,
      ExitCode: s.exitCode,
      StartedAt: s.startedAt,
    },
  };
  process.stdout.write(JSON.stringify(cmd.includes("--format") ? row : [row]) + "\\n");
} else if (cmd[0] === "container" && cmd[1] === "start") {
  const s = load();
  if (s.refuseStart) process.exit(1);
  if (!s.running) {
    s.startCount++;
    s.running = true;
    s.pid = ${process.pid};
    s.startedAt = new Date(Date.now() + s.startCount * 1000).toISOString();
    save(s);
  }
  process.stdout.write(s.containerId + "\\n");
} else {
  process.exit(1);
}
`,
    { mode: 0o700 },
  );
  const fakeDockerResolved = await realpath(fakeDockerPath);
  const fakeDockerSha256 = sha(await readFile(fakeDockerResolved));
  const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
  const hostFingerprint = canonicalDigest({
    machineId,
    daemonId,
    installationId,
    stateRoot: stateBase,
  });

  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin,
    upstream: `https://127.0.0.1:${upstreamPort}`,
    upstreamServerName: "upstream.test",
    upstreamCaFile: cert.certPath,
    upstreamCaSha256: sha(cert.cert),
    executable: fakeCaddyResolved,
    executableSha256: fakeCaddySha256,
    configurationFile: join(ingressConfigDir, "Caddyfile"),
    dataDirectory: ingressDataDir,
    tls: { kind: "local-fixture-ca" },
    httpPort: publicHttpPort,
    httpsPort: publicHttpsPort,
    ...(hnsRedirect ? { hnsRedirect } : {}),
  };

  const target = {
    installationId,
    daemonId,
    docker: fakeDockerResolved,
    dockerSha256: fakeDockerSha256,
    socket: dockerSocketPath,
    dockerConfig: dockerConfigDir,
    stateRoot: stateBase,
    maintenanceDirectory: maintenanceDir,
    resourceDirectory: resourceDir,
    outputDirectory: outputDir,
    cwd: sandbox,
    environment: {
      PATH: "/usr/bin:/bin",
      HOME: process.env.HOME ?? homeDir,
      TZ: "UTC",
    },
    hostWriters: [],
    allowedReadOnlyRoots: [releaseFixture.root],
    allowedWritableRoots: [stateBase, nativeRuntimeDir],
    containers: [containerSpec],
  };

  const nowMs = Date.now();
  const policy: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: releaseFixture.bootstrap.artifactDigest,
    bootstrapSourceDigest: releaseFixture.bootstrap.sourceDigest,
    installationId,
    generation: 1,
    issuedAt: nowMs - 10_000,
    expiresAt: nowMs + 3_600_000,
    origin,
    hostFingerprint,
    graph: releaseFixture.baseGraph,
    target,
    ingress,
    currentAdmissionFile: join(admissionDir, "web2-host-admission.json"),
    bindingDirectory: bindingDir,
    nativeRuntimeDirectory: nativeRuntimeDir,
  };
  const signedPolicy = releaseFixture.sign(policy);

  const {
    communityId: _c,
    communityKey: _k,
    installationId: _i,
    ...directoryDeployment
  } = draft.deployment.directoryProfile;
  const client = createPublicClient({
    transport: http(rpc.url, { retryCount: 0 }),
  });
  const chain = {
    client,
    send: fetch,
    now: () => BigInt(Math.floor(Date.now() / 1000)),
    maxSafeBlockAgeSeconds: 600n,
    deployment: directoryDeployment,
    registrar: registrarAddress,
    registrarRevision: 1n,
  };

  const targetDigestValue = web2TargetDigest(target, ingress, nativeRuntimeDir);

  let capturedPort: LinuxWeb2Installation | undefined;
  let cutoverHook: ((wizardDirectory: string) => Promise<void>) | undefined;
  let backendLoadHook: (() => Promise<void>) | undefined;
  let ensMirrorOptions: Web2BootstrapInputs["communityEnsMirror"];
  let wizardEnsMirror: Parameters<Web2BootstrapInputs["createWizard"]>[0]["ensMirror"];

  const makeBindingInputs = async (bindingPolicy = signedPolicy): Promise<{
    binding: Web2RuntimeBindingInputs;
    closeControl: () => Promise<void>;
  }> => {
    const control = await acquireWeb2ServiceControl(controlDir, installationId);
    const binding: Web2RuntimeBindingInputs = {
      bootstrap: releaseFixture.bootstrapRecord,
      trust: releaseFixture.trust,
      policy: bindingPolicy,
      lease: control.lease,
      chain,
      now: () => Date.now(),
      signRelease: async (body) => releaseFixture.sign(body),
      signApplicationRelease: async (body) => releaseFixture.sign(body),
      signAdmission: async (body) => releaseFixture.sign(body),
      signProfile: async (body) => releaseFixture.sign(body),
    };
    return { binding, closeControl: control.closeControl };
  };

  const fixtureBackendPath = join(sandbox, "fixture-backend.mjs");
  const backendKey = `${sandbox}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  backendRegistry().set(backendKey, async (backendFile) => {
    await backendLoadHook?.();
    // Read the policy from the file, as the installed backend does.
    const { bindingPolicy } = JSON.parse(await readFile(backendFile, "utf8")) as {
      bindingPolicy: typeof signedPolicy;
    };
    const { binding, closeControl } = await makeBindingInputs(bindingPolicy);
    const resumeRenewalCutover = cutoverHook;
    const absent = (): never => { throw Error("managed_record_absent_here"); };
    return {
      binding,
      // As in production. This site has no managed record, so nothing collects.
      collector: { managed: { bytes: absent, read: async () => absent() }, confirmedPins: absent },
      ...(resumeRenewalCutover ? { resumeRenewalCutover } : {}),
      ...(ensMirrorOptions ? { communityEnsMirror: ensMirrorOptions } : {}),
      closeControl,
      createWizard: async ({ installation, ensMirror }): Promise<PairedOperatorRuntime> => {
        wizardEnsMirror = ensMirror;
        capturedPort = installation;
        const server = createHttpServer((_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        });
        return {
          server,
          listen: async (port: number) => {
            server.listen(port, "127.0.0.1");
            await once(server, "listening");
          },
          close: () =>
            new Promise<void>((resolve) => server.close(() => resolve())),
        };
      },
    };
  });
  t.after(() => {
    backendRegistry().delete(backendKey);
  });

  await writeFile(
    fixtureBackendPath,
    `export async function createWeb2BootstrapInputs(backendFile) {
  const registry = globalThis[${JSON.stringify(BACKEND_REGISTRY_KEY)}];
  const factory = registry?.get(${JSON.stringify(backendKey)});
  if (typeof factory !== "function") throw new Error("missing_fixture_backend_factory");
  return factory(backendFile);
}
`,
    { mode: 0o600 },
  );
  const resolvedBackendPath = await realpath(fixtureBackendPath);

  const runtimeProfileFile = join(sandbox, "web2-runtime-profile.json");
  await writeFile(
    runtimeProfileFile,
    JSON.stringify({
      schema: "pirate.linux-web2-runtime/1",
      installationId,
      backendConfigurationFile: resolvedBackendPath,
      wizardDirectory: wizardDir,
      pairingNonceDirectory: pairingNonceDir,
      frontPort,
      innerPort,
    }) + "\n",
    { mode: 0o600 },
  );
  const configurationFile = join(sandbox, "web2-local-installation.json");
  const config: Web2LocalInstallationConfiguration = {
    schema: "pirate.web2-local-installation/1",
    release: releaseFixture.bootstrapRecord,
    trust: releaseFixture.trust,
    runtimeProfileFile,
  };
  await writeFile(configurationFile, JSON.stringify(config) + "\n", {
    mode: 0o600,
  });
  // The service start reads the signed policy here before it opens the backend.
  const secretsDir = join(sandbox, "service-secrets");
  await mkdir(secretsDir, { mode: 0o700 });
  const saveBackendPolicy = (bindingPolicy: typeof signedPolicy) =>
    writeFile(
      join(secretsDir, "backend.json"),
      JSON.stringify({ bindingPolicy }) + "\n",
      { mode: 0o600 },
    );
  await saveBackendPolicy(signedPolicy);

  // Thin adapter around the real installed-release.ts so openWeb2ServiceInputs
  // runs genuine Ed25519 + SHA-256 disk verification and real scope enforcement
  // while matching the test runner's Node path/version and loader flag.
  const nodePath = await realpath(process.execPath);
  const installedReleaseUrl = new URL(
    "../deploy/linux/installed-release.ts",
    import.meta.url,
  ).href;
  const releaseShimPath = join(sandbox, "installed-release-adapter.mjs");
  await writeFile(
    releaseShimPath,
    `import {
  verifyWeb2BootstrapRelease as realVerifyWeb2BootstrapRelease,
  installedExecutionPaths as realInstalledExecutionPaths,
} from ${JSON.stringify(installedReleaseUrl)};

export async function verifyWeb2BootstrapRelease(record, trust, scope) {
  const verified = await realVerifyWeb2BootstrapRelease(record, trust, scope);
  return {
    ...verified,
    execution: { ...verified.execution, nodeVersion: process.version },
  };
}

export function installedExecutionPaths(release) {
  const real = realInstalledExecutionPaths({
    ...release,
    execution: { ...release.execution, nodeVersion: "v24.18.1" },
  });
  return {
    ...real,
    node: ${JSON.stringify(nodePath)},
    loader: "fixture-loader",
    backend: ${JSON.stringify(resolvedBackendPath)},
  };
}
`,
    { mode: 0o600 },
  );
  const releaseShimUrl = pathToFileURL(await realpath(releaseShimPath)).href;

  const serviceUrl = new URL(
    `../deploy/linux/web2-service.ts?startup-bounds=${Date.now()}-${Math.random().toString(16).slice(2)}`,
    import.meta.url,
  );
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        context.parentURL === serviceUrl.href &&
        specifier === "./installed-release.ts"
      ) {
        return { shortCircuit: true, url: releaseShimUrl };
      }
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const serviceMod = (await import(
    serviceUrl.href
  )) as typeof import("../deploy/linux/web2-service.ts");

  async function withRuntimeEnv<T>(run: () => Promise<T>): Promise<T> {
    const previousFlags = process.execArgv;
    const { NODE_PATH, NODE_OPTIONS } = process.env;
    try {
      delete process.env.NODE_PATH;
      delete process.env.NODE_OPTIONS;
      process.execArgv = ["--import", "fixture-loader"];
      return await run();
    } finally {
      if (NODE_PATH !== undefined) process.env.NODE_PATH = NODE_PATH;
      if (NODE_OPTIONS !== undefined) process.env.NODE_OPTIONS = NODE_OPTIONS;
      process.execArgv = previousFlags;
    }
  }

  return {
    rpc,
    draft,
    wizardDir,
    config,
    configurationFile,
    releaseFixture,
    hostFingerprint,
    targetDigestValue,
    serviceMod,
    withRuntimeEnv,
    makeBindingInputs,
    dockerStatePath,
    getPort: () => capturedPort,
    setCutoverHook: (
      hook: ((wizardDirectory: string) => Promise<void>) | undefined,
    ) => {
      cutoverHook = hook;
    },
    signedPolicy,
    saveBackendPolicy,
    origin,
    siteCertificate: cert.cert,
    siteRootFile,
    hnsRedirect,
    /** What the running service recorded in its own boot folder. */
    async bootRecords(phase: string) {
      const lock = JSON.parse(await readFile(join(controlDir, "active-web2-service.json"), "utf8"));
      const rows = [];
      for (const name of await readdir(controlDir)) {
        if (!name.startsWith("service-boot-")) continue;
        for (const file of await readdir(join(controlDir, name))) {
          const row = JSON.parse(await readFile(join(controlDir, name, file), "utf8"));
          if (row.phase === phase && row.operationId === lock.operationId) rows.push(row.facts);
        }
      }
      return rows;
    },
    setEnsMirror: (options: typeof ensMirrorOptions) => {
      ensMirrorOptions = options;
    },
    wizardEnsMirror: () => wizardEnsMirror,
    setBackendLoadHook: (hook: (() => Promise<void>) | undefined) => {
      backendLoadHook = hook;
    },
    setActivePlanMeta: (meta: typeof activePlanMeta) => {
      activePlanMeta = meta;
    },
    upstreamRequests: () => upstreamRequests,
    resetUpstreamRequests: () => {
      upstreamRequests = 0;
    },
  };
}

test(
  "web2-service startup and port actions bound installed artifact scans to 1 per operation while preserving live proofs, readback and tamper refusal",
  { timeout: 120000 },
  async (t) => {
    const h = await createServiceHarness(t);
    const capture = captureVerificationEvents();
    t.after(capture.restore);

    const closed: string[] = [], write = process.stderr.write.bind(process.stderr);
    t.mock.method(process.stderr, "write", ((chunk: unknown, ...rest: never[]) => {
      if (typeof chunk === "string" && chunk.includes('"event":"web2_collector_closed"')) closed.push(JSON.parse(chunk).reason);
      return write(chunk as string, ...rest);
    }) as typeof process.stderr.write);

    // 1. Fresh unbound startup: 1 scan across openWeb2ServiceInputs + binder creation + beforeListen.
    capture.reset();
    const session1 = await h.withRuntimeEnv(() =>
      h.serviceMod.launchWeb2LocalInstallation(h.config, h.configurationFile),
    );
    let session1Closed = false;
    t.after(async () => {
      if (!session1Closed) await session1.shutdownService();
    });
    const freshStartupScans = capture.count();
    console.error(
      JSON.stringify({
        metric: "web2-service-fresh-startup",
        scans: freshStartupScans,
      }),
    );
    assert.equal(
      freshStartupScans,
      1,
      `expected 1 scan on fresh launchWeb2LocalInstallation, got ${freshStartupScans}`,
    );

    // A launched service looks for something to collect by itself. This site
    // was signed without a publisher, so its source says no.
    for (let n = 0; !closed.length && n < 500; n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(closed, ["installation_not_supported"]);

    const port1 = h.getPort();
    assert(port1, "launchWeb2LocalInstallation must supply installation port");

    // 2. First port.prepare(draft): 1 scan across binder.bind + createWeb2Installation + installation.prepare.
    capture.reset();
    h.rpc.resetCount();
    const summary = await port1.prepare(h.draft);
    const prepareScans = capture.count();
    const prepareRpc = h.rpc.blockQueries();
    console.error(
      JSON.stringify({
        metric: "web2-service-port-prepare",
        scans: prepareScans,
        rpcBlockQueries: prepareRpc,
      }),
    );
    assert.equal(
      prepareScans,
      1,
      `expected 1 scan in port.prepare(), got ${prepareScans}`,
    );
    assert.ok(
      prepareRpc >= 2,
      `live chain checks must remain active in port.prepare() (saw ${prepareRpc})`,
    );

    h.setActivePlanMeta({
      planId: summary.planId,
      generation: summary.binding.generation,
      durableScope: summary.binding.durableScope,
      releaseArtifactDigest: summary.binding.releaseArtifactDigest,
      releaseSourceDigest: summary.binding.releaseSourceDigest,
      targetDigest: h.targetDigestValue,
      hostFingerprint: h.hostFingerprint,
    });
    const selection = { planId: summary.planId, planDigest: summary.planDigest };

    // 3. port.apply(selection): 1 scan across binder.retained + installation.apply (live readback & auth kept).
    capture.reset();
    h.rpc.resetCount();
    h.resetUpstreamRequests();
    const applyObs = await port1.apply(selection);
    const applyScans = capture.count();
    const applyRpc = h.rpc.blockQueries();
    const applyUpstream = h.upstreamRequests();
    assert.equal(applyObs.state, "running");
    console.error(
      JSON.stringify({
        metric: "web2-service-port-apply",
        scans: applyScans,
        rpcBlockQueries: applyRpc,
        upstreamRequests: applyUpstream,
      }),
    );
    assert.equal(
      applyScans,
      1,
      `expected 1 scan in port.apply(), got ${applyScans}`,
    );
    assert.ok(
      applyRpc >= 4,
      `live chain checks must remain active in port.apply() (saw ${applyRpc})`,
    );
    assert.ok(
      applyUpstream >= 2,
      `independent upstream and ingress readback must remain active (saw ${applyUpstream})`,
    );

    // 4. Independent port.status(selection): 1 fresh scan (never 0, never 2).
    capture.reset();
    h.rpc.resetCount();
    const statusObs = await port1.status(selection);
    const statusScans = capture.count();
    const statusRpc = h.rpc.blockQueries();
    assert.equal(statusObs.state, "running");
    console.error(
      JSON.stringify({
        metric: "web2-service-port-status",
        scans: statusScans,
        rpcBlockQueries: statusRpc,
      }),
    );
    assert.equal(
      statusScans,
      0,
      `expected no full scan of an unchanged release in port.status(), got ${statusScans}`,
    );
    assert.ok(
      statusRpc >= 2,
      `live chain checks must remain active in port.status() (saw ${statusRpc})`,
    );

    // 5. Independent port.checkPublishingActivation(selection): 1 fresh scan.
    capture.reset();
    h.rpc.resetCount();
    await port1.checkPublishingActivation!(selection);
    const checkPubScans = capture.count();
    const checkPubRpc = h.rpc.blockQueries();
    console.error(
      JSON.stringify({
        metric: "web2-service-port-check-publishing",
        scans: checkPubScans,
        rpcBlockQueries: checkPubRpc,
      }),
    );
    assert.equal(
      checkPubScans,
      1,
      `expected 1 scan in port.checkPublishingActivation(), got ${checkPubScans}`,
    );
    assert.ok(
      checkPubRpc >= 2,
      `live chain checks must remain active in checkPublishingActivation (saw ${checkPubRpc})`,
    );

    // 6. Clean stop + retained restart: 1 scan across openWeb2ServiceInputs + binder + beforeListen resumeOriginal.
    await session1.shutdownService();
    session1Closed = true;

    capture.reset();
    h.rpc.resetCount();
    h.resetUpstreamRequests();
    const session2 = await h.withRuntimeEnv(() =>
      h.serviceMod.launchWeb2LocalInstallation(h.config, h.configurationFile),
    );
    let session2Closed = false;
    t.after(async () => {
      if (!session2Closed) await session2.shutdownService();
    });
    const retainedStartupScans = capture.count();
    const retainedStartupRpc = h.rpc.blockQueries();
    const retainedStartupUpstream = h.upstreamRequests();
    console.error(
      JSON.stringify({
        metric: "web2-service-retained-startup",
        scans: retainedStartupScans,
        rpcBlockQueries: retainedStartupRpc,
        upstreamRequests: retainedStartupUpstream,
      }),
    );
    assert.equal(
      retainedStartupScans,
      1,
      `expected 1 scan on retained launchWeb2LocalInstallation, got ${retainedStartupScans}`,
    );
    assert.ok(
      retainedStartupRpc >= 4,
      `live chain checks must remain active on retained startup (saw ${retainedStartupRpc})`,
    );
    assert.ok(
      retainedStartupUpstream >= 2,
      `independent readback must remain active on retained startup (saw ${retainedStartupUpstream})`,
    );

    // 7. Subsequent port.status(selection) compares every path with the startup check: no full scan while nothing moved.
    const port2 = h.getPort();
    assert(port2);
    capture.reset();
    const postRestartStatus = await port2.status(selection);
    assert.equal(postRestartStatus.state, "running");
    assert.equal(
      capture.count(),
      0,
      "later port.status() after restart must not read an unchanged release again",
    );

    // 8. Tampering a file on disk between operations is caught immediately by every next operation.
    await h.releaseFixture.tamperFile(
      "wizard/index.html",
      "TAMPERED_BETWEEN_OPERATIONS\n",
    );

    capture.reset();
    await assert.rejects(
      port2.status(selection),
      /complete_release_bytes_changed/,
    );
    assert.equal(
      capture.count(),
      1,
      "tampered port.status() must perform 1 fresh scan and refuse",
    );

    capture.reset();
    await assert.rejects(
      port2.apply(selection),
      /complete_release_bytes_changed/,
    );
    assert.equal(
      capture.count(),
      1,
      "tampered port.apply() must perform 1 fresh scan and refuse",
    );

    await session2.shutdownService();
    session2Closed = true;

    capture.reset();
    await assert.rejects(
      h.withRuntimeEnv(() =>
        h.serviceMod.launchWeb2LocalInstallation(h.config, h.configurationFile),
      ),
      /complete_release_bytes_changed/,
    );
    assert.equal(
      capture.count(),
      1,
      "tampered restart must perform 1 fresh scan and refuse",
    );
  },
);

test(
  "mutable resumeRenewalCutover transition never reuses pre-cutover verification scope and catches post-cutover tamper",
  { timeout: 120000 },
  async (t) => {
    const h = await createServiceHarness(t);
    const capture = captureVerificationEvents();
    t.after(capture.restore);

    // 1. Clean cutover still forces fresh verification after resumeRenewalCutover.
    let cutoverCalls = 0;
    h.setCutoverHook(async () => {
      cutoverCalls++;
    });
    capture.reset();
    const session = await h.withRuntimeEnv(() =>
      h.serviceMod.launchWeb2LocalInstallation(h.config, h.configurationFile),
    );
    await session.shutdownService();
    assert.equal(cutoverCalls, 1);
    assert.equal(
      capture.count(),
      2,
      "startup with resumeRenewalCutover must rescan after the mutable cutover transition",
    );

    // 2. Tamper occurring during resumeRenewalCutover is caught immediately after cutover.
    h.setCutoverHook(async () => {
      await h.releaseFixture.tamperFile(
        "wizard/index.html",
        "TAMPERED_DURING_CUTOVER\n",
      );
    });
    capture.reset();
    await assert.rejects(
      h.withRuntimeEnv(() =>
        h.serviceMod.launchWeb2LocalInstallation(h.config, h.configurationFile),
      ),
      /complete_release_bytes_changed/,
    );
    assert.equal(
      capture.count(),
      2,
      "tamper during resumeRenewalCutover must trigger a fresh failing post-cutover scan",
    );
  },
);

test(
  "standalone openWeb2ServiceInputs and createWeb2BootstrapInstallation bound each independent call to 1 scan",
  { timeout: 120000 },
  async (t) => {
    const h = await createServiceHarness(t);
    const capture = captureVerificationEvents();
    t.after(capture.restore);

    // 1. Standalone openWeb2ServiceInputs performs 1 scan (baseline: 2).
    capture.reset();
    const opened = await h.withRuntimeEnv(() =>
      h.serviceMod.openWeb2ServiceInputs(h.config, h.configurationFile),
    );
    await opened.inputs.closeControl();
    assert.equal(
      capture.count(),
      1,
      "standalone openWeb2ServiceInputs must perform 1 scan",
    );

    // 2. Standalone createWeb2BootstrapInstallation + prepare + apply + standalone resumeOriginal.
    const control1 = await h.makeBindingInputs();
    let control1Closed = false;
    t.after(async () => {
      if (!control1Closed) await control1.closeControl();
    });
    capture.reset();
    const inst1 = await createWeb2BootstrapInstallation(
      control1.binding,
      h.wizardDir,
    );
    let inst1Closed = false;
    t.after(async () => {
      if (!inst1Closed) await inst1.shutdownService();
    });
    assert.equal(
      capture.count(),
      1,
      "standalone createWeb2BootstrapInstallation must perform 1 initial scan",
    );

    capture.reset();
    const summary = await inst1.port.prepare(h.draft);
    assert.equal(capture.count(), 1, "port.prepare() must perform 1 scan");
    h.setActivePlanMeta({
      planId: summary.planId,
      generation: summary.binding.generation,
      durableScope: summary.binding.durableScope,
      releaseArtifactDigest: summary.binding.releaseArtifactDigest,
      releaseSourceDigest: summary.binding.releaseSourceDigest,
      targetDigest: h.targetDigestValue,
      hostFingerprint: h.hostFingerprint,
    });
    const selection = { planId: summary.planId, planDigest: summary.planDigest };

    capture.reset();
    const applied = await inst1.port.apply(selection);
    assert.equal(applied.state, "running");
    assert.equal(capture.count(), 1, "port.apply() must perform 1 scan");

    await inst1.shutdownService();
    inst1Closed = true;
    await control1.closeControl();
    control1Closed = true;

    // 3. Fresh standalone createWeb2BootstrapInstallation + standalone resumeOriginal: 1 scan each.
    const control2 = await h.makeBindingInputs();
    let control2Closed = false;
    t.after(async () => {
      if (!control2Closed) await control2.closeControl();
    });
    capture.reset();
    const inst2 = await createWeb2BootstrapInstallation(
      control2.binding,
      h.wizardDir,
    );
    let inst2Closed = false;
    t.after(async () => {
      if (!inst2Closed) await inst2.shutdownService();
    });
    assert.equal(capture.count(), 1);

    capture.reset();
    await inst2.resumeOriginal();
    const standaloneResumeScans = capture.count();
    console.error(
      JSON.stringify({
        metric: "web2-service-standalone-resume",
        scans: standaloneResumeScans,
      }),
    );
    assert.equal(
      standaloneResumeScans,
      1,
      `expected 1 scan in standalone resumeOriginal(), got ${standaloneResumeScans}`,
    );

    capture.reset();
    const statusObs = await inst2.port.status(selection);
    assert.equal(statusObs.state, "running");
    assert.equal(
      capture.count(),
      1,
      "standalone port.status() must perform 1 fresh scan",
    );

    await inst2.shutdownService();
    inst2Closed = true;
    await control2.closeControl();
    control2Closed = true;

    // 4. Forged verification scopes are refused on all scoped entrypoints.
    const forgedScope = {} as InstalledArtifactVerificationScope;
    await assert.rejects(
      h.withRuntimeEnv(() =>
        h.serviceMod.openWeb2ServiceInputs(
          h.config,
          h.configurationFile,
          undefined,
          forgedScope,
        ),
      ),
      /invalid_installed_artifact_verification_scope/,
    );
    const control3 = await h.makeBindingInputs();
    let control3Closed = false;
    t.after(async () => {
      if (!control3Closed) await control3.closeControl();
    });
    await assert.rejects(
      createWeb2BootstrapInstallation(
        control3.binding,
        h.wizardDir,
        undefined,
        forgedScope,
      ),
      /invalid_installed_artifact_verification_scope/,
    );
    await control3.closeControl();
    control3Closed = true;
  },
);

test(
  "a signed policy replaced between the service guard and the backend load is refused, and the released control lock allows the next start",
  { timeout: 120000 },
  async (t) => {
    const h = await createServiceHarness(t);
    // The target is unchanged, so the signed HOME is the same.
    const replacement = h.releaseFixture.sign({
      ...h.signedPolicy.body,
      expiresAt: h.signedPolicy.body.expiresAt + 1,
    });
    h.setBackendLoadHook(() => h.saveBackendPolicy(replacement));
    await assert.rejects(
      h.withRuntimeEnv(() =>
        h.serviceMod.launchWeb2LocalInstallation(h.config, h.configurationFile),
      ),
      { message: "web2_service_policy_changed" },
    );

    // The backend held the real control lock when the start was refused. A
    // service never takes over an existing lock, so this start needs its release.
    h.setBackendLoadHook(undefined);
    await h.saveBackendPolicy(h.signedPolicy);
    const session = await h.withRuntimeEnv(() =>
      h.serviceMod.launchWeb2LocalInstallation(h.config, h.configurationFile),
    );
    await session.shutdownService();
  },
);

// Ways the optional mirror could hurt the site or publish what nobody approved:
// 1. A missing, exposed or swapped admission stops the whole service.
// 2. Damaged or exposed mirror state stops the whole service.
// 3. The service reports a fault but the overdue renewal still publishes.
// 4. The Wizard opens the refused mirror a second time.
// 5. A fault stays silent, or the mirror does not return after the repair.
test(
  "a faulty ENS admission or mirror state switches off only the mirror and the installed site still answers",
  { timeout: 180000 },
  async (t) => {
    const h = await createServiceHarness(t);
    const { communityId } = h.draft.enrollment;
    const { installationId } = h.signedPolicy.body;
    const folder = join(dirname(h.configurationFile), "ens");
    await mkdir(folder, { mode: 0o700 });
    const admissionFile = join(folder, "admission.json");
    const rootCid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    const ipns = "k51qzi5uqu5dgjzqhjs5bljlzxk4xmj5qbpu8rlpt9lfqmvs9aqlwmgczp8ry0";
    const receipt = {
      schema: "pirate.listener-offline-check/1", canonicalOrigin: h.origin, expectedCommunityId: communityId,
      sourceCommit: "c".repeat(40), rootCid, carSha256: "d".repeat(64), releaseManifestSha256: "e".repeat(64),
    };
    const record = (keyLabel: string) => JSON.stringify(h.releaseFixture.sign({
      schema: "pirate.web2-ens-mirror-admission/1", installationId, canonicalOrigin: h.origin, receipt,
      carFile: join(folder, "site.car"),
      ensConfig: { rpcUrl: "https://ens-rpc.example", keyLabel, expectedIpns: ipns, allowCreate: false },
    })) + "\n";
    const approved = record("approved-listener"), swapped = record("another-listener");
    await writeFile(admissionFile, approved, { mode: 0o600 });

    // A publication that is two days old, so every healthy start must renew it.
    const stateDir = join(h.wizardDir, "ens-mirror"), journal = join(stateDir, "web2-ens-mirror-original.json");
    await mkdir(stateDir, { mode: 0o700 });
    await writeFile(join(stateDir, "filebase-ipns.token"), "invented-token", { mode: 0o600 });
    const overdue = JSON.stringify({
      schema: "pirate.web2-ens-mirror-original/1", revision: 1, communityId, canonicalOrigin: h.origin, ens: "site.eth",
      published: { ipns, rootCid, carSha256: receipt.carSha256, sourceCommit: receipt.sourceCommit,
        publishedAt: Math.floor(Date.now() / 1000) - 2 * 86_400, ttlSeconds: 604_800 },
      check: null,
    });
    let published = 0, ticked: ((outcome: string) => void) | undefined;
    const refuse = async () => assert.fail("nothing here confirms a publication");
    h.setEnsMirror({
      admissionFile, canonicalIngress: { port: 443, caFile: "/unused" },
      provider: { publishEnsListener: refuse, checkEnsContent: refuse,
        async republishEnsListener() { published++; return { ipns, rootCid }; } },
      clientBootstrapTransport: async () => Response.json({ schema: "pirate.community-client-config/1",
        canonicalOrigin: h.origin, communityId, mirrors: [rootCid] }),
      renewal: { onTick: (result) => ticked?.(result.outcome) },
    });
    await h.saveBackendPolicy(h.releaseFixture.sign({
      ...h.signedPolicy.body, ensMirrorAdmissionSha256: sha(approved),
      graph: { ...h.signedPolicy.body.graph,
        applicationBindings: [{ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([rootCid]) }] },
    }));

    const notices: Record<string, unknown>[] = [];
    const write = process.stderr.write.bind(process.stderr);
    t.mock.method(process.stderr, "write", ((chunk: unknown, ...rest: never[]) => {
      if (typeof chunk === "string" && chunk.includes('"event":"ens_mirror_')) {
        notices.push(JSON.parse(chunk));
        return true;
      }
      return write(chunk as string, ...rest);
    }) as typeof process.stderr.write);

    /** A visitor's own request through the public HTTPS listener. */
    const visit = () => new Promise<number>((resolve, reject) => {
      const call = httpsRequest(h.origin + "/?nonce=0x" + "1".repeat(64), { ca: h.siteCertificate, agent: false }, (reply) => {
        reply.resume();
        reply.on("end", () => resolve(reply.statusCode!));
      });
      call.on("error", reject);
      call.end();
    });
    const launch = () => h.withRuntimeEnv(() => h.serviceMod.launchWeb2LocalInstallation(h.config, h.configurationFile));

    const first = await launch();
    let open: typeof first | undefined = first;
    t.after(() => open?.shutdownService());
    const summary = await h.getPort()!.prepare(h.draft);
    h.setActivePlanMeta({
      planId: summary.planId, generation: summary.binding.generation, durableScope: summary.binding.durableScope,
      releaseArtifactDigest: summary.binding.releaseArtifactDigest, releaseSourceDigest: summary.binding.releaseSourceDigest,
      targetDigest: h.targetDigestValue, hostFingerprint: h.hostFingerprint,
    });
    assert.equal((await h.getPort()!.apply({ planId: summary.planId, planDigest: summary.planDigest })).state, "running");
    await first.shutdownService();
    open = undefined;

    const restart = async (label: string, reason: string | null, damage: () => Promise<unknown>) => {
      await rm(admissionFile, { force: true });
      await writeFile(admissionFile, approved, { mode: 0o600 });
      await rm(journal, { force: true, recursive: true });
      await writeFile(journal, overdue, { mode: 0o600 });
      await chmod(stateDir, 0o700);
      await damage();
      notices.length = published = 0;
      const tick = new Promise<string>((resolve) => { ticked = resolve; });
      open = await launch();
      assert.equal(await visit(), 200, label);
      if (reason === null) {
        assert.equal(await tick, "renewed", label);
        assert.equal(published, 1, label);
        assert(h.wizardEnsMirror(), label);
        assert.deepEqual(notices, [], label);
        assert.deepEqual(await h.bootRecords("ens-mirror-enabled"), [{}], label);
      } else {
        // The healthy renewal starts at once, so this wait would show one.
        await new Promise((resolve) => setTimeout(resolve, 250));
        assert.equal(published, 0, label);
        if (reason === "web2_ens_mirror_original_missing") {
          assert.deepEqual(notices, [{ level: "info", event: "ens_mirror_state_created", reason,
            action: "confirm_publication_in_wizard" }], label);
        } else {
          assert.equal(h.wizardEnsMirror(), null, label);
          assert.deepEqual(notices, [{ level: "error", event: "ens_mirror_disabled", reason,
            action: "continue_without_ens_mirror" }], label);
          assert.deepEqual(await h.bootRecords("ens-mirror-disabled"), [{ reason }], label);
          assert.deepEqual(await h.bootRecords("ens-mirror-enabled"), [], label);
        }
      }
      await open.shutdownService();
      open = undefined;
      t.diagnostic(`${label}: site 200, ENS ${reason ?? "renewed"}`);
    };

    await restart("healthy", null, async () => {});
    await restart("swapped admission", "web2_ens_mirror_admission_digest_mismatch", () => writeFile(admissionFile, swapped));
    await restart("missing admission", "ENOENT", () => rm(admissionFile));
    await restart("admission mode 0644", "backend_private_file_required", () => chmod(admissionFile, 0o644));
    await restart("damaged admission", "web2_ens_mirror_admission_digest_mismatch", () => writeFile(admissionFile, "{"));
    await restart("damaged state", "web2_ens_mirror_original_changed", () => writeFile(journal, "{"));
    assert.equal(await readFile(journal, "utf8"), "{", "the damaged state stays for the operator");
    await restart("state mode 0644", "web2_ens_mirror_original_unreadable", () => chmod(journal, 0o644));
    await restart("state is a folder", "web2_ens_mirror_original_unreadable", async () => {
      await rm(journal);
      await mkdir(journal);
    });
    await restart("state folder mode 0755", "backend_private_directory_required", () => chmod(stateDir, 0o755));
    await restart("missing state", "web2_ens_mirror_original_missing", () => rm(journal));
    assert.equal((await lstat(journal)).mode & 0o777, 0o600);
    await restart("repaired", null, async () => {});
  },
);

// Every start checks the whole signed policy again before the ingress starts.
// 1. One of those checks still requires a sound redirect leaf and stops the site.
// 2. The site answers, but nobody learns that the second name is gone.
// 3. The name does not come back after the repair without a new approval.
test(
  "a faulty redirect certificate costs only that name through a complete service start",
  { timeout: 180000 },
  async (t) => {
    const h = await createServiceHarness(t, { hnsHostname: "club.18p" });
    const leaf = h.hnsRedirect!, name = leaf.hnsHostname, port = Number(new URL(h.origin).port);
    const cert = await readFile(leaf.tlsCertFile), key = await readFile(leaf.tlsKeyFile);
    const notices: Record<string, unknown>[] = [];
    const write = process.stderr.write.bind(process.stderr);
    t.mock.method(process.stderr, "write", ((chunk: unknown, ...rest: never[]) => {
      if (typeof chunk === "string" && chunk.includes('"event":"hns_redirect_')) notices.push(JSON.parse(chunk));
      return write(chunk as string, ...rest);
    }) as typeof process.stderr.write);
    const visit = (servername: string, ca: Buffer, path: string) => new Promise<number>((resolve, reject) => {
      const call = httpsRequest({ hostname: "127.0.0.1", port, servername, ca, path, agent: false,
        headers: { Host: `${servername}:${port}` } }, (reply) => {
        reply.resume();
        reply.on("end", () => resolve(reply.statusCode!));
      });
      call.on("error", reject);
      call.end();
    });
    let open: Awaited<ReturnType<typeof h.serviceMod.launchWeb2LocalInstallation>> | undefined;
    t.after(() => open?.shutdownService());
    const start = async () => {
      open = await h.withRuntimeEnv(() => h.serviceMod.launchWeb2LocalInstallation(h.config, h.configurationFile));
    };
    const stop = async () => {
      await open!.shutdownService();
      open = undefined;
    };
    await start();
    const summary = await h.getPort()!.prepare(h.draft);
    h.setActivePlanMeta({
      planId: summary.planId, generation: summary.binding.generation, durableScope: summary.binding.durableScope,
      releaseArtifactDigest: summary.binding.releaseArtifactDigest, releaseSourceDigest: summary.binding.releaseSourceDigest,
      targetDigest: h.targetDigestValue, hostFingerprint: h.hostFingerprint,
    });
    assert.equal((await h.getPort()!.apply({ planId: summary.planId, planDigest: summary.planDigest })).state, "running");
    await stop();

    const restart = async (label: string, reason: string | null, damage: () => Promise<unknown>) => {
      for (const [file, bytes] of [[leaf.tlsCertFile, cert], [leaf.tlsKeyFile, key]] as const) {
        await writeFile(file, bytes, { mode: 0o600 });
        await chmod(file, 0o600);
      }
      await damage();
      notices.length = 0;
      await start();
      assert.equal(await visit("community.test", await readFile(h.siteRootFile), "/?nonce=0x" + "1".repeat(64)), 200, label);
      const records = await h.bootRecords("public-ingress-redirect-disabled");
      if (reason === null) {
        assert.equal(await visit(name, cert, "/"), 302, label);
        assert.deepEqual([notices, records], [[], []], label);
      } else {
        await assert.rejects(visit(name, cert, "/"), /alert|ECONNRESET/i, label);
        assert.deepEqual(notices, [{ level: "error", event: "hns_redirect_disabled", hnsHostname: name, reason,
          action: "continue_without_redirect" }], label);
        assert.deepEqual(records, [{ hnsHostname: name, reason }], label);
      }
      await stop();
      t.diagnostic(`${label}: site 200, redirect ${reason ?? "302"}`);
    };
    await restart("healthy", null, async () => {});
    await restart("damaged certificate", "hns_tls_cert_changed", () => writeFile(leaf.tlsCertFile, "damaged"));
    await restart("missing key", "ENOENT", () => rm(leaf.tlsKeyFile));
    await restart("exposed key", "backend_private_file_required", () => chmod(leaf.tlsKeyFile, 0o644));
    await restart("repaired", null, async () => {});
  },
);

// A fresh service could start a returned container on intent alone, or fail
// before the Wizard can recheck approval. A past return must not block restart.
test("an interrupted return leaves the Wizard available before the first start", { timeout: 120000 }, async (t) => {
  const h = await createServiceHarness(t);
  const control = await h.makeBindingInputs();
  let service = await createWeb2BootstrapInstallation(control.binding, h.wizardDir);
  try {
    const plan = await service.port.prepare(h.draft);
    const selection = { planId: plan.planId, planDigest: plan.planDigest };
    h.setActivePlanMeta({ ...selection, generation: plan.binding.generation, durableScope: plan.binding.durableScope,
      releaseArtifactDigest: plan.binding.releaseArtifactDigest, releaseSourceDigest: plan.binding.releaseSourceDigest,
      targetDigest: h.targetDigestValue, hostFingerprint: h.hostFingerprint });
    const read = async () => JSON.parse(await readFile(h.dockerStatePath, "utf8"));
    const change = async (patch: object) => writeFile(h.dockerStatePath, JSON.stringify({ ...await read(), ...patch }));
    await change({ refuseStart: true });
    await assert.rejects(service.port.apply(selection), /backend_command_failed_or_custody_uncertain/);
    await service.shutdownService();
    await change({ refuseStart: false });
    const created = await read();
    assert.deepEqual([created.created, created.startedAt, created.startCount], [true, "", 0]);

    // Even a lone hold is evidence of a return. It cannot authorize a start.
    const plans = h.signedPolicy.body.bindingDirectory;
    const hold = join(plans, "web2-return-hold.json"), intent = join(plans, "web2-start-intent.json");
    const before = await readFile(intent);
    await writeFile(hold, "{}", { mode: 0o600 });
    service = await createWeb2BootstrapInstallation(control.binding, h.wizardDir);
    await service.resumeOriginal();
    assert.equal((await service.port.status(selection)).state, "unavailable");
    await assert.rejects(service.port.apply(selection), /community_return_not_approved/);
    assert.deepEqual(await read(), created);
    await change({ created: false });
    await assert.rejects(service.port.apply(selection), /original_start_effect_uncertain/);
    assert.equal((await read()).created, false);
    await change({ created: true, startedAt: new Date().toISOString() });
    await assert.rejects(service.port.apply(selection), /community_return_server_in_use/);
    assert.deepEqual(await readFile(intent), before);
    assert.equal((await read()).startCount, 0);

    // Without return evidence this is the ordinary lost start reply.
    await change({ startedAt: "" });
    await rm(hold);
    assert.equal((await service.port.apply(selection)).state, "running");
    await writeFile(hold, "{}", { mode: 0o600 });
    await service.resumeOriginal();
    assert.equal((await service.port.status(selection)).state, "running");
    assert.equal((await read()).startCount, 1);
  } finally {
    try { await service.shutdownService(); } finally { await control.closeControl(); }
  }
});
