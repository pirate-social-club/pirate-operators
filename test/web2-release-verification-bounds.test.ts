import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createPublicClient, http, keccak256, toFunctionSelector, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { acquireOperation } from "../deploy/linux/backend-state.ts";
import {
  canonicalDigest,
  signRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import {
  createInstalledArtifactVerificationScope,
  verifyInstalledRelease,
  verifyWeb2BootstrapRelease,
  type FullRelease,
  type InstalledArtifactVerificationScope,
  type Web2BootstrapRelease,
} from "../deploy/linux/installed-release.ts";
import type { InstalledContainer } from "../deploy/linux/local-target-controller.ts";
import type { PublicIngress } from "../deploy/linux/public-ingress.ts";
import { runWeb2Native, type Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import { createWeb2Installation } from "../deploy/linux/web2-local-installation.ts";
import { createWeb2BootstrapInstallation } from "../deploy/linux/web2-service.ts";
import {
  createWeb2RuntimeBinder,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import { authenticateWeb2Enrollment, type Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { installationAuthorityFixture } from "./fixtures/linux-web2-installation.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import {
  enrollmentDocument,
  enrollmentTypedData,
  parseEnrollment,
  planDocument,
} from "../packages/community/hosted-enrollment.ts";
import {
  installationReadbackTypedData,
  type Web2InstallationReadbackProof,
} from "../packages/community/web2-installation-readback.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { directoryV3Runtime } from "../packages/community/generated/directory-v3.ts";
import {
  directoryV3Build,
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import type { Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { linuxWeb2DraftFrom, type LinuxWeb2Draft } from "../packages/community-setup/linux-web2-profile.ts";
import { leaseDistinctLoopbackPorts } from "./fixtures/distinct-loopback-ports.ts";

const execute = promisify(execFile);
const sha = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

// Public local test keys only (never funded outside disposable local fixtures).
const controllerAccount = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);
const publisherAccount = privateKeyToAccount(
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
);
const registrarAddress =
  "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address;
const directoryAddress =
  "0x1111111111111111111111111111111111111111" as Address;
const postsAddress =
  "0x2222222222222222222222222222222222222222" as Address;
const postsRuntimeCode = "0x60016000526001601ff3" as Hex;
const postsRuntimeCodeHash = keccak256(postsRuntimeCode);
const directoryRuntimeCode = directoryV3Runtime;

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
              ...(parsed.outcome ? { outcome: parsed.outcome as "verified" | "refused" } : {}),
              ...(typeof parsed.elapsedMs === "number" ? { elapsedMs: parsed.elapsedMs } : {}),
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
    events() {
      return [...events];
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

function runParentDir() {
  const parent = process.env.PIRATE_TEST_RUN_PARENT;
  assert(
    typeof parent === "string" && parent.startsWith("/run/"),
    "Root supplies owned private /run parent",
  );
  return parent;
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
  const selectors: string[] = [];
  let blockTimestamp = Math.floor(Date.now() / 1000) - 5;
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
          selectors.push(String(rpc.params?.[0]));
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
              miner: "0x0000000000000000000000000000000000000000",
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
    selectors,
    resetCount: () => {
      blockQueries = 0;
      selectors.length = 0;
    },
    setTimestamp: (ts: number) => {
      blockTimestamp = ts;
    },
    close: () =>
      new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function createWeb2ReleaseFixture(options?: {
  extraFiles?: number;
  workerdScript?: string;
  stateBase?: string;
  readbackKeyFile?: string;
  tlsKeyFile?: string;
  tlsCertFile?: string;
  listenAddress?: string;
  directoryRuntimeBinding?: string;
}) {
  const tempRoot = process.env.TMPDIR;
  assert(tempRoot, "TMPDIR must be set");
  const root = await mkdtemp(join(tempRoot, "pirate-verify-bounds-rel-"));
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
  await put(
    "workerd",
    options?.workerdScript ?? "#!/bin/sh\nexit 0\n",
    0o555,
  );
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
  const extraFiles = options?.extraFiles ?? 120;
  for (let i = 0; i < extraFiles; i++) {
    await put(
      `toolchain/node_modules/inert-fixture/file-${String(i).padStart(4, "0")}.js`,
      `export const index = ${i};\n` + "x".repeat(512) + "\n",
    );
  }

  const stateBase = options?.stateBase ?? "/var/lib/fixture-web2";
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
    installationId: "fixture-web2-installation",
    durableScope: scope,
    releaseRoot: root,
    schemaPath: join(root, "workerd.capnp"),
    stateRoots: Object.fromEntries(
      ["database", "objects", "jobs", "scheduler", "configuration", "readiness"].map(
        (k) => [k, join(stateBase, k)],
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
    listenAddress: options?.listenAddress ?? "127.0.0.1:19999",
    tls: {
      keyFile: options?.tlsKeyFile ?? "/run/fixture-web2/tls.key",
      certificateFile: options?.tlsCertFile ?? "/run/fixture-web2/tls.crt",
    },
    migrationPlanFile: join(root, "migration-plan.json"),
    probePlanFile: "/run/fixture-web2/probe.json",
    readbackKeyFile: options?.readbackKeyFile ?? "/run/fixture-web2/readback.key",
  };
  const fullRelease: FullRelease = {
    ...bootstrap,
    schema: "pirate.complete-linux-web2-release/1",
    requiredRoles: baseGraph.requiredRoles,
    graph: {
      ...baseGraph,
      directoryRuntimeBinding:
        options?.directoryRuntimeBinding ?? '{"fixture":"not authority"}',
    },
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
  const fullRecord = sign(fullRelease);
  await setTreeModes(root, 0o555);

  return {
    root,
    bootstrap,
    fullRelease,
    baseGraph,
    trust,
    sign,
    bootstrapRecord,
    fullRecord,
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
    controller: controllerAccount.address.toLowerCase() as Address,
    publisher: publisherAccount.address.toLowerCase() as Address,
    operatorPayments: "0x3333333333333333333333333333333333333333" as Address,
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
      moderationSigner: "0x5555555555555555555555555555555555555555" as Address,
    },
    publisherRevocations: [],
  };
  const configurationUri = "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  const parsedProfile = parseWeb2ProfileDocument(profile);
  const plan = prepareWeb2Registration(
    parsedProfile,
    configuration,
    configurationUri,
    registrarAddress,
    1n,
  );
  const enrollmentId = hashText(`fixture-enrollment:${origin}`);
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
  const controllerSignature = await controllerAccount.signTypedData(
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
  return { draft, profile, configuration, enrollmentId, communityId };
}

test(
  "installed-release scoped verification bounds duplicate scans, rejects forged scopes and detects fresh tamper",
  { timeout: 60000 },
  async (t) => {
    const f = await createWeb2ReleaseFixture({ extraFiles: 120 });
    t.after(f.close);
    const capture = captureVerificationEvents();
    t.after(capture.restore);

    const scope = createInstalledArtifactVerificationScope();

    // 1. Bootstrap + repeated bootstrap + matching full release share 1 scan inside one scope.
    await verifyWeb2BootstrapRelease(f.bootstrapRecord, f.trust, scope);
    assert.equal(capture.count(), 1, "first bootstrap verify must perform 1 genuine scan");
    await verifyWeb2BootstrapRelease(f.bootstrapRecord, f.trust, scope);
    assert.equal(capture.count(), 1, "repeat bootstrap verify in same scope must reuse proof");
    await verifyInstalledRelease(f.fullRecord, f.trust, scope);
    assert.equal(
      capture.count(),
      1,
      "full release with identical immutable files in same scope must reuse proof",
    );

    // 2. Signature and graph checks still run on every call even with a warm scope.
    const badSig: SignedRecord<FullRelease> = {
      ...structuredClone(f.fullRecord),
      signature: Buffer.alloc(64, 7).toString("base64url"),
    };
    await assert.rejects(
      verifyInstalledRelease(badSig, f.trust, scope),
      /record_signature_invalid/,
    );
    const badGraph = f.sign({
      ...structuredClone(f.fullRelease),
      requiredRoles: ["application"],
    });
    await assert.rejects(verifyInstalledRelease(badGraph, f.trust, scope));

    // 2b. Different trust identity in the same scope triggers a fresh scan.
    const altKeys = generateKeyPairSync("ed25519");
    const altTrust: TrustAnchor = {
      keyId: "public-test-issuer-alt",
      spki: altKeys.publicKey
        .export({ format: "der", type: "spki" })
        .toString("base64"),
    };
    const altPkcs8 = altKeys.privateKey.export({ format: "der", type: "pkcs8" });
    try {
      const altRecord = signRecord(f.fullRelease, altTrust, altPkcs8);
      await verifyInstalledRelease(altRecord, altTrust, scope);
      assert.equal(
        capture.count(),
        2,
        "different trust identity in same scope must trigger a fresh scan",
      );
    } finally {
      altPkcs8.fill(0);
    }

    // 3. Forged caller-supplied scope object is refused.
    await assert.rejects(
      verifyInstalledRelease(
        f.fullRecord,
        f.trust,
        {} as InstalledArtifactVerificationScope,
      ),
      /invalid_installed_artifact_verification_scope/,
    );
    await assert.rejects(
      verifyWeb2BootstrapRelease(
        f.bootstrapRecord,
        f.trust,
        Object.create(null) as InstalledArtifactVerificationScope,
      ),
      /invalid_installed_artifact_verification_scope/,
    );

    // 4. Different immutable bytes in the same scope trigger a fresh scan (and refuse on mismatch).
    const changedManifest = f.sign({
      ...structuredClone(f.fullRelease),
      files: {
        ...f.fullRelease.files,
        "wizard/index.html": "0".repeat(64),
      },
    });
    await assert.rejects(
      verifyInstalledRelease(changedManifest, f.trust, scope),
      /complete_release_bytes_changed/,
    );
    assert.equal(
      capture.count(),
      3,
      "different immutable bytes must trigger a fresh scan even within the same scope",
    );

    // 5. After tampering on disk, a new scope (new operation) and unscoped call both detect tamper.
    await f.tamperFile("wizard/index.html", "TAMPERED_AFTER_SCOPE\n");
    const freshScope = createInstalledArtifactVerificationScope();
    await assert.rejects(
      verifyInstalledRelease(f.fullRecord, f.trust, freshScope),
      /complete_release_bytes_changed/,
    );
    assert.equal(capture.count(), 4, "fresh scope must scan disk again");
    // Failed scan must never be cached inside freshScope.
    await assert.rejects(
      verifyInstalledRelease(f.fullRecord, f.trust, freshScope),
      /complete_release_bytes_changed/,
    );
    assert.equal(capture.count(), 5, "failed scan must never be cached in scope");
    await assert.rejects(
      verifyInstalledRelease(f.fullRecord, f.trust),
      /complete_release_bytes_changed/,
    );
    assert.equal(capture.count(), 6, "unscoped verify must always scan disk");
  },
);

for (const scenario of ["authorization", "registration", "playback", "replacement", "custody", "during", 56, 67, 68] as const) test(
  scenario === "playback" ? "private playback outage closes only Live across application startup, reader loss and restart" :
  scenario === "authorization" || scenario === "registration" ?
    "runWeb2Native performs 1 inventory scan per native launch and restart with " + scenario :
    "private playback outage protects " + (typeof scenario === "number" ? scenario + " runtime bytes" : {
      replacement: "reader continuity across release and feed reads",
      custody: "custody after a successful probe", during: "custody during a media response",
    }[scenario]),
  { timeout: 60000 },
  async (t) => {
    // An authorization may be safe while the registration is still absent.
    // Exercise a second, actual registration to distinguish settlement.
    const registered = scenario === "registration" ? await installationAuthorityFixture() : undefined;
    const rpc = registered ? {
      url: registered.chain.deployment.rpcUrl,
      close: registered.close,
      selectors: registered.chain.blockTags,
      blockQueries: () => registered.chain.rpcMethods.filter(m => m === "eth_getBlockByNumber").length,
      resetCount() {
        registered.chain.rpcMethods.length = 0;
        registered.chain.blockTags.length = 0;
      },
    } : await startFixtureRpcServer();
    t.after(rpc.close);

    const tempRoot = process.env.TMPDIR;
    assert(tempRoot, "TMPDIR must be set");
    const sandbox = await mkdtemp(join(tempRoot, "pirate-launch-bounds-"));
    const stateBase = join(sandbox, "state");
    const maintenanceDir = join(sandbox, "maintenance");
    const admissionDir = join(sandbox, "admission");
    const ordinary = scenario === "authorization" || scenario === "registration";
    const length = typeof scenario === "number" ? scenario : 55;
    const prefix = join(runParentDir(), length >= 67 ? "pw2-界-" : "pw2-");
    const privateRunDir = await mkdtemp(ordinary ? join(runParentDir(), "pw2-launch-bounds-") :
      prefix + "x".repeat(length - 6 - Buffer.byteLength(prefix)));
    if (!ordinary) assert.equal(Buffer.byteLength(privateRunDir), length);
    await chmod(privateRunDir, 0o700);
    t.after(async () => {
      await rm(privateRunDir, { recursive: true, force: true });
      await rm(sandbox, { recursive: true, force: true });
    });
    for (const dir of [
      stateBase,
      maintenanceDir,
      admissionDir,
      join(stateBase, "database"),
      join(stateBase, "objects"),
      join(stateBase, "jobs"),
      join(stateBase, "scheduler"),
      join(stateBase, "configuration"),
      join(stateBase, "readiness"),
    ]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }

    const workerdScript = `#!${process.execPath}
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, basename } from "node:path";

const capnpPath = process.argv[process.argv.length - 1];
const mode = basename(capnpPath, ".capnp");
const socketPath = join(dirname(capnpPath), mode + ".sock");
const capnpText = readFileSync(capnpPath, "utf8");
const match = capnpText.match(/name="BOOT_ID",text="([a-f0-9]{64})"/);
const bootId = match ? match[1] : "";
const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  if (req.url === "/fixture-binding") {
    const address = capnpText.split('name="community-live-writer",external=(address="unix:')[1]?.split('"')[0];
    return res.end(JSON.stringify({ bootId, address }));
  }
  res.end(JSON.stringify({ initialized: true, bootId, releaseSha256: "0".repeat(64) }));
});
server.listen(socketPath);
const shutdown = () => {
  server.close(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;

    const origin = "https://community.test:18443";
    const { draft } = registered ?? await createAuthorizedWeb2Draft(origin, rpc.url);
    if (registered) await registered.chain.holdSafe(registered.chain.enrolled.receipt.blockNumber - 1n);
    const f = await createWeb2ReleaseFixture({
      extraFiles: 120,
      workerdScript,
      stateBase,
      directoryRuntimeBinding: JSON.stringify(draft.deployment),
    });
    t.after(f.close);

    const admissionFile = join(admissionDir, "web2-host-admission.json");
    const targetDigest = canonicalDigest({ fixtureTarget: true });
    const hostFingerprint = canonicalDigest({ fixtureHost: true });
    const planId = "web2-" + draft.enrollment.enrollmentId.slice(2);
    const nowMs = Date.now();
    const admissionRecord = f.sign({
      schema: "pirate.linux-web2-host-admission/1",
      installationId: f.fullRelease.graph.installationId,
      directoryInstallationId: draft.enrollment.installationId,
      communityId: draft.enrollment.communityId,
      generation: 1,
      issuedAt: nowMs - 1000,
      expiresAt: nowMs + 600_000,
      hostFingerprint,
      releaseArtifactDigest: f.fullRelease.artifactDigest,
      targetDigest,
      draftDigest: canonicalDigest(draft),
      revokedPlanIds: [],
    });
    await writeFile(admissionFile, JSON.stringify(admissionRecord) + "\n", {
      mode: 0o600,
    });

    const installPlan: Web2InstallPlan = {
      schema: "pirate.linux-web2-install-plan/1",
      planId,
      installationId: f.fullRelease.graph.installationId,
      durableScope: f.fullRelease.graph.durableScope,
      generation: 1,
      draft,
      releaseArtifactDigest: f.fullRelease.artifactDigest,
      releaseSourceDigest: f.fullRelease.sourceDigest,
      targetDigest,
      hostFingerprint,
      enrollment: registered ? await authenticateWeb2Enrollment({
        ...registered.authority, initialSetup: true,
      }, draft) : {
        schema: "pirate.linux-web2-installation-authorization/1",
        enrollmentId: draft.enrollment.enrollmentId,
        controller: draft.configuration.controller,
        enrollmentSha256: canonicalDigest(draft.authorization!.enrollment),
        expiresAt: String(parseEnrollment(draft.authorization!.enrollment).expiresAt),
        includedBlock: "256",
        includedBlockHash: ("0x" + "ab".repeat(32)) as Hex,
        observedAt: String(Math.floor(nowMs / 1000)),
        configurationRevision: draft.configuration.configurationRevision,
        configurationSha256: canonicalDigest(draft.configuration),
      },
      registrationAuthority: {
        registrar: registered?.authority.registrar ?? registrarAddress,
        registrarRevision: String(registered?.authority.registrarRevision ?? 1),
        maxSafeBlockAgeSeconds: "600",
      },
    };
    await writeFile(
      join(stateBase, "configuration", "web2-original.json"),
      JSON.stringify(f.sign(installPlan)) + "\n",
      { mode: 0o600 },
    );

    const launchConfig: Web2LaunchConfiguration = {
      schema: "pirate.linux-web2-launch/1",
      release: f.fullRecord,
      applicationRelease: f.sign(web2ApplicationReleaseBody(f.fullRelease)),
      trust: f.trust,
      currentAdmissionFile: admissionFile,
      minimumGeneration: 1,
      privateRuntimeDirectory: privateRunDir,
      maintenanceDirectory: maintenanceDir,
    };
    const launchConfigPath = join(stateBase, "configuration", "web2-launch.json");
    await writeFile(launchConfigPath, JSON.stringify(launchConfig) + "\n", {
      mode: 0o600,
    });

    if (!ordinary) {
      const { playbackOutage } = await import("./fixtures/web2-playback-outage.ts");
      return playbackOutage(t, launchConfigPath, launchConfig, f.sign, scenario);
    }

    const capture = captureVerificationEvents();
    t.after(capture.restore);

    const runOneLaunch = async () => {
      const started = performance.now();
      const promise = runWeb2Native(launchConfigPath);
      // Wait until serve-readback.json is written in the latest boot dir, then signal clean stop.
      const deadline = Date.now() + 20_000;
      let stopped = false;
      while (!stopped && Date.now() < deadline) {
        const dirs = await readdir(privateRunDir);
        for (const d of dirs) {
          const files = await readdir(join(privateRunDir, d)).catch((): string[] => []);
          if (files.includes("serve-readback.json")) {
            process.emit("SIGTERM");
            stopped = true;
            break;
          }
        }
        if (!stopped) await new Promise((r) => setTimeout(r, 25));
      }
      assert(stopped, "serve-readback.json was not written before timeout");
      await promise;
      return performance.now() - started;
    };

    // First launch
    rpc.resetCount();
    const firstMs = await runOneLaunch();
    const firstScans = capture.count();
    const firstRpcBlocks = rpc.blockQueries();
    assert("includedBlock" in installPlan.enrollment);
    assert(rpc.selectors.includes("latest"), "setup must check the pending original");
    if (registered) {
      registered.chain.releaseSafe();
      await registered.chain.rpc("anvil_mine", ["0x40", "0x0"]);
    }
    console.error(
      JSON.stringify({
        metric: "web2-launch-first",
        scans: firstScans,
        rpcBlockQueries: firstRpcBlocks,
        elapsedMs: Math.round(firstMs),
      }),
    );
    assert.ok(
      firstRpcBlocks >= 7,
      `mutable enrollment/chain checks must still run across all stages (saw ${firstRpcBlocks})`,
    );
    assert.equal(
      firstScans,
      1,
      `expected exactly 1 inventory scan per native launch, got ${firstScans}`,
    );

    // Second launch (fresh operation / restart) must perform a fresh scan.
    capture.reset();
    // Remove previous boot dirs so we detect the new serve-readback.json cleanly.
    for (const d of await readdir(privateRunDir)) {
      await rm(join(privateRunDir, d), { recursive: true, force: true });
    }
    rpc.resetCount();
    const secondMs = await runOneLaunch();
    assert(rpc.selectors.includes("safe"));
    assert.equal(rpc.selectors.includes("latest"), !registered,
      "only the authorization without a registration may stay pending after restart");
    const secondScans = capture.count();
    console.error(
      JSON.stringify({
        metric: "web2-launch-second",
        scans: secondScans,
        elapsedMs: Math.round(secondMs),
      }),
    );
    assert.equal(
      secondScans,
      1,
      `second independent launch must perform 1 fresh scan, got ${secondScans}`,
    );

    if (registered) {
      // The server restarts after approval 4 is safe and before it is signed.
      // The site starts as it was. Any other change is still refused.
      await registered.chain.publishPrivatePracticeRevision(await registered.chain.deployLearningResultsV5());
      for (const d of await readdir(privateRunDir))
        await rm(join(privateRunDir, d), { recursive: true, force: true });
      await runOneLaunch();
      const boot = (await readdir(privateRunDir))[0]!;
      assert.doesNotMatch(await readFile(join(privateRunDir, boot, "serve.capnp"), "utf8"),
        /COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON/);
      await registered.chain.nextRevision();
      await assert.rejects(runWeb2Native(launchConfigPath), { code: "install_current_authority_changed" });
    }

    // Tamper on disk must be detected by the next launch.
    capture.reset();
    await f.tamperFile("wizard/index.html", "TAMPERED_LAUNCH\n");
    await assert.rejects(
      runWeb2Native(launchConfigPath),
      /complete_release_bytes_changed/,
    );
    assert.equal(capture.count(), 1, "tampered launch must perform 1 fresh scan and refuse");
  },
);

test(
  "web2-runtime-binding and web2-local-installation bound scans to 1 per bounded operation and rescan on next op or tamper",
  { timeout: 60000 },
  async (t) => {
    const rpc = await startFixtureRpcServer();
    t.after(rpc.close);

    const tempRoot = process.env.TMPDIR;
    assert(tempRoot, "TMPDIR must be set");
    const sandbox = await mkdtemp(join(tempRoot, "pirate-install-bounds-"));
    const stateBase = join(sandbox, "state");
    const bindingDir = join(stateBase, "configuration");
    const wizardDir = join(sandbox, "wizard");
    const controlDir = join(sandbox, "control");
    const admissionDir = join(sandbox, "admission");
    const maintenanceDir = join(sandbox, "maintenance");
    const ingressDataDir = join(sandbox, "ingress-data");
    const ingressConfigDir = join(sandbox, "ingress-config");
    const privateRunDir = await mkdtemp(join(runParentDir(), "pw2-inst-bounds-"));
    await chmod(privateRunDir, 0o700);
    t.after(async () => {
      await rm(privateRunDir, { recursive: true, force: true });
      await rm(sandbox, { recursive: true, force: true });
    });
    for (const dir of [
      stateBase,
      bindingDir,
      wizardDir,
      controlDir,
      admissionDir,
      maintenanceDir,
      ingressDataDir,
      join(ingressDataDir, "pki", "authorities", "local"),
      ingressConfigDir,
      join(stateBase, "database"),
      join(stateBase, "objects"),
      join(stateBase, "jobs"),
      join(stateBase, "scheduler"),
      join(stateBase, "readiness"),
    ]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }

    // Reserved until the test ends: the ingress starts seconds later.
    const leasedPorts = await leaseDistinctLoopbackPorts(3);
    t.after(() => leasedPorts.release());
    const [upstreamPort, publicHttpsPort, publicHttpPort] = leasedPorts.ports;
    const origin = `https://127.0.0.1:${publicHttpsPort}`;

    const cert = await createSelfSignedCert(sandbox, "tls");
    await writeFile(
      join(ingressDataDir, "pki", "authorities", "local", "root.crt"),
      cert.cert,
      { mode: 0o600 },
    );

    const { draft, configuration } = await createAuthorizedWeb2Draft(origin, rpc.url);

    // Upstream HTTPS server: fails first 5 probes with 503 on fresh apply (6 probes total),
    // then responds 200 with a real EIP-712 signed installation readback proof.
    let pendingBootProbesRemaining = 5;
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

    const handleReadbackRequest = async (
      req: import("node:http").IncomingMessage,
      res: import("node:http").ServerResponse,
      isDirectUpstream: boolean,
    ) => {
      if (isDirectUpstream) upstreamRequests++;
      const parsed = new URL(req.url ?? "/", "https://127.0.0.1");
      if (isDirectUpstream && pendingBootProbesRemaining > 0) {
        pendingBootProbesRemaining--;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "boot_pending" }));
        return;
      }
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
      const signature = await publisherAccount.signTypedData(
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
      (req, res) => void handleReadbackRequest(req, res, true),
    );
    upstreamServer.listen(upstreamPort, "127.0.0.1");
    await once(upstreamServer, "listening");
    t.after(
      () => new Promise<void>((resolve) => upstreamServer.close(() => resolve())),
    );

    // Local HTTPS ingress server (for throughIngress=true observation) spawned by fake Caddy.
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
// The listener is up before the public address can complete TLS.
let unready = 3;
server.prependListener("connection", (socket) => {
  if (unready-- > 0) socket.destroy();
});
server.listen(${publicHttpsPort}, "127.0.0.1");
const stop = () => server.close(() => process.exit(0));
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`,
      { mode: 0o700 },
    );
    const fakeCaddyResolved = await realpath(fakeCaddyPath);
    const fakeCaddySha256 = sha(await readFile(fakeCaddyResolved));

    const f = await createWeb2ReleaseFixture({
      extraFiles: 120,
      stateBase,
      listenAddress: `127.0.0.1:${upstreamPort}`,
      tlsKeyFile: cert.keyPath,
      tlsCertFile: cert.certPath,
    });
    t.after(f.close);

    // Fake Docker binary + socket for createLocalController.
    const daemonId = "fixture-verify-bounds-daemon";
    const dockerSocketPath = join(privateRunDir, "docker.sock");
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

    const installationId = f.baseGraph.installationId;
    const containerKey = "community";
    const containerName = "pirate-fixture-community";
    const nativeLaunchFile = join(bindingDir, "web2-launch.json");
    const containerArgv = [
      join(f.root, f.bootstrap.execution.node),
      join(f.root, "full-launch.mjs"),
      nativeLaunchFile,
    ];
    const containerMounts = [
      { source: f.root, target: f.root, readOnly: true },
      { source: stateBase, target: stateBase, readOnly: false },
      { source: privateRunDir, target: privateRunDir, readOnly: false },
    ];
    const configObj = {
      Labels: {
        "io.pirate.installation": installationId,
        "io.pirate.resource": containerKey,
      },
      Image: f.bootstrap.imageId,
      Entrypoint: [containerArgv[0]],
      Cmd: containerArgv.slice(1),
    };
    const containerSpec: InstalledContainer = {
      key: containerKey,
      name: containerName,
      imageId: f.bootstrap.imageId,
      argv: containerArgv,
      configurationDigest: canonicalDigest(configObj),
      ingress: true,
      user: "1000:1000",
      roles: f.baseGraph.requiredRoles,
      network: "a".repeat(64),
      ports: [{ ip: "127.0.0.1", host: upstreamPort, container: upstreamPort }],
      mounts: containerMounts,
    };

    const { hostname } = await import("node:os");
    const hostName = hostname();
    const shQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
    const dockerStatePath = join(sandbox, "docker-state.sh");
    const containerId = sha(`container:${installationId}:${containerKey}`);
    await writeFile(
      dockerStatePath,
      [
        "CREATED=0",
        `CONTAINER_ID=${shQuote(containerId)}`,
        "RUNNING=0",
        "PID=0",
        "STARTED_AT=''",
        "EXIT_CODE=0",
        "START_COUNT=0",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    const infoJson = JSON.stringify({
      ID: daemonId,
      Name: hostName,
      OSType: "linux",
      Architecture: "x86_64",
      ServerVersion: "27.0.0-fixture",
      KernelVersion: "6.8.0-fixture",
      Driver: "overlay2",
      CgroupVersion: "2",
    });
    const networkInspectJson = JSON.stringify([
      { Id: containerSpec.network, Driver: "bridge", Scope: "local" },
    ]);
    const inspectRowPrefix =
      JSON.stringify({
        Id: containerId,
        Name: "/" + containerSpec.name,
        Mounts: containerSpec.mounts.map((m) => ({
          Source: m.source,
          Destination: m.target,
          RW: !m.readOnly,
        })),
        Image: containerSpec.imageId,
        Config: configObj,
        HostConfig: {
          Privileged: false,
          ReadonlyRootfs: true,
          PidMode: "",
          RestartPolicy: { Name: "no" },
          CapDrop: ["ALL"],
        },
      }).slice(0, -1) + ',"State":{';

    const fakeDockerPath = join(sandbox, "fake-docker.sh");
    await writeFile(
      fakeDockerPath,
      `#!/bin/sh
set -eu
umask 077

STATE=${shQuote(dockerStatePath)}
INFO_JSON=${shQuote(infoJson)}
NETWORK_INSPECT_JSON=${shQuote(networkInspectJson)}
INSPECT_PREFIX=${shQuote(inspectRowPrefix)}
OWNER_PID=${process.pid}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --host|--config)
      if [ "$#" -ge 2 ]; then
        shift 2
      else
        shift
      fi
      ;;
    *)
      break
      ;;
  esac
done

load_state() {
  . "$STATE"
}

save_state() {
  tmp_state="\${STATE}.tmp.$$"
  printf "CREATED=%s\\nCONTAINER_ID='%s'\\nRUNNING=%s\\nPID=%s\\nSTARTED_AT='%s'\\nEXIT_CODE=%s\\nSTART_COUNT=%s\\n" "$CREATED" "$CONTAINER_ID" "$RUNNING" "$PID" "$STARTED_AT" "$EXIT_CODE" "$START_COUNT" > "$tmp_state"
  mv -f "$tmp_state" "$STATE"
}

is_alive() {
  [ -n "$1" ] && [ "$1" -gt 0 ] 2>/dev/null && kill -0 "$1" 2>/dev/null
}

cmd0="\${1-}"
cmd1="\${2-}"

if [ "$cmd0" = "info" ]; then
  printf '%s' "$INFO_JSON"
elif [ "$cmd0" = "network" ] && [ "$cmd1" = "inspect" ]; then
  printf '%s' "$NETWORK_INSPECT_JSON"
elif [ "$cmd0" = "container" ] && [ "$cmd1" = "ls" ]; then
  load_state
  if [ "$CREATED" -eq 1 ]; then
    printf '%s\\n' "$CONTAINER_ID"
  fi
elif [ "$cmd0" = "container" ] && [ "$cmd1" = "create" ]; then
  load_state
  CREATED=1
  RUNNING=0
  PID=0
  save_state
  printf '%s\\n' "$CONTAINER_ID"
elif [ "$cmd0" = "inspect" ]; then
  load_state
  alive=0
  if [ "$RUNNING" -eq 1 ] && is_alive "$PID"; then
    alive=1
  elif [ "$RUNNING" -eq 1 ]; then
    RUNNING=0
    PID=0
    save_state
  fi
  if [ "$alive" -eq 1 ]; then
    status="running"
    running_json="true"
    reported_pid="$PID"
  else
    if [ "$START_COUNT" -gt 0 ]; then
      status="exited"
    else
      status="created"
    fi
    running_json="false"
    reported_pid="0"
  fi
  has_format=0
  for arg in "$@"; do
    if [ "$arg" = "--format" ]; then
      has_format=1
      break
    fi
  done
  if [ "$has_format" -eq 1 ]; then
    printf '%s"Status":"%s","Running":%s,"Paused":false,"Restarting":false,"Dead":false,"Pid":%s,"ExitCode":%s,"StartedAt":"%s"}}\\n' "$INSPECT_PREFIX" "$status" "$running_json" "$reported_pid" "$EXIT_CODE" "$STARTED_AT"
  else
    printf '[%s"Status":"%s","Running":%s,"Paused":false,"Restarting":false,"Dead":false,"Pid":%s,"ExitCode":%s,"StartedAt":"%s"}}]\\n' "$INSPECT_PREFIX" "$status" "$running_json" "$reported_pid" "$EXIT_CODE" "$STARTED_AT"
  fi
elif [ "$cmd0" = "container" ] && [ "$cmd1" = "start" ]; then
  load_state
  if [ "$RUNNING" -ne 1 ]; then
    START_COUNT=$((START_COUNT + 1))
    RUNNING=1
    PID="$OWNER_PID"
    now_epoch=$(date -u +%s)
    start_epoch=$((now_epoch + START_COUNT))
    STARTED_AT=$(date -u -d "@$start_epoch" +%Y-%m-%dT%H:%M:%S.000Z)
    save_state
  fi
  printf '%s\\n' "$CONTAINER_ID"
else
  exit 1
fi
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
    };

    const dockerConfigDir = join(sandbox, "docker-config");
    const resourceDir = join(sandbox, "resources");
    const outputDir = join(sandbox, "output");
    const homeDir = join(sandbox, "home");
    for (const dir of [dockerConfigDir, resourceDir, outputDir, homeDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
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
      environment: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? homeDir, TZ: "UTC" },
      hostWriters: [],
      allowedReadOnlyRoots: [f.root],
      allowedWritableRoots: [stateBase, privateRunDir],
      containers: [containerSpec],
    };

    const lease = await acquireOperation(
      controlDir,
      "web2-verify-bounds",
      installationId,
      { purpose: "verify-bounds-regression" },
      await readlink("/proc/self/ns/pid"),
    );

    const nowMs = Date.now();
    const policy: Web2RuntimeBindingPolicy = {
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: f.bootstrap.artifactDigest,
      bootstrapSourceDigest: f.bootstrap.sourceDigest,
      installationId,
      generation: 1,
      issuedAt: nowMs - 10_000,
      expiresAt: nowMs + 600_000,
      origin,
      hostFingerprint,
      graph: f.baseGraph,
      target,
      ingress,
      currentAdmissionFile: join(admissionDir, "web2-host-admission.json"),
      bindingDirectory: bindingDir,
      nativeRuntimeDirectory: privateRunDir,
    };

    const { communityId: _c, communityKey: _k, installationId: _i, ...directoryDeployment } =
      draft.deployment.directoryProfile;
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

    const capture = captureVerificationEvents();
    t.after(capture.restore);

    const bindingInputs: Parameters<typeof createWeb2BootstrapInstallation>[0] = {
      bootstrap: f.bootstrapRecord,
      trust: f.trust,
      policy: f.sign(policy),
      lease,
      chain,
      now: () => Date.now(),
      signRelease: async (body) => f.sign(body),
      signApplicationRelease: async (body) => f.sign(body),
      signAdmission: async (body) => f.sign(body),
      signProfile: async (body) => f.sign(body),
    };
    const binder = await createWeb2RuntimeBinder(
      bindingInputs,
      wizardDir,
    );
    assert.equal(capture.count(), 1, "binder creation performs 1 initial scan");

    // 1. Fresh binder.bind(draft) must perform 1 scan (baseline: 6).
    capture.reset();
    const bindStart = performance.now();
    const hostInputs = await binder.bind(draft);
    const bindMs = performance.now() - bindStart;
    const bindScans = capture.count();
    console.error(
      JSON.stringify({ metric: "binder-bind", scans: bindScans, elapsedMs: Math.round(bindMs) }),
    );
    assert.equal(bindScans, 1, `expected 1 scan in binder.bind(), got ${bindScans}`);

    // 2. binder.retained() must perform 1 scan (baseline: 2).
    capture.reset();
    const retainedStart = performance.now();
    const retainedInputs = await binder.retained();
    const retainedMs = performance.now() - retainedStart;
    const retainedScans = capture.count();
    assert(retainedInputs);
    console.error(
      JSON.stringify({
        metric: "binder-retained",
        scans: retainedScans,
        elapsedMs: Math.round(retainedMs),
      }),
    );
    assert.equal(retainedScans, 1, `expected 1 scan in binder.retained(), got ${retainedScans}`);

    // Create installation service (1 initial verification at service creation).
    capture.reset();
    const service = await createWeb2Installation(hostInputs);
    t.after(() => service.shutdownService());
    assert.equal(capture.count(), 1, "createWeb2Installation performs 1 initial scan");

    const targetDigestValue = web2TargetDigest(
      target,
      ingress,
      privateRunDir,
    );

    // 3. service.prepare(draft) must perform 1 scan (baseline: 2).
    capture.reset();
    const prepStart = performance.now();
    const summary = await service.prepare(draft);
    const prepMs = performance.now() - prepStart;
    const prepScans = capture.count();
    console.error(
      JSON.stringify({ metric: "install-prepare", scans: prepScans, elapsedMs: Math.round(prepMs) }),
    );
    assert.equal(prepScans, 1, `expected 1 scan in service.prepare(), got ${prepScans}`);

    activePlanMeta = {
      planId: summary.planId,
      generation: summary.binding.generation,
      durableScope: summary.binding.durableScope,
      releaseArtifactDigest: summary.binding.releaseArtifactDigest,
      releaseSourceDigest: summary.binding.releaseSourceDigest,
      targetDigest: targetDigestValue,
      hostFingerprint,
    };

    const selection = { planId: summary.planId, planDigest: summary.planDigest };

    // 4. Fresh 1-container apply with 6 probes must perform 1 scan (baseline: 20).
    capture.reset();
    rpc.resetCount();
    upstreamRequests = 0;
    pendingBootProbesRemaining = 5;
    const freshApplyStart = performance.now();
    const freshObs = await service.apply(selection);
    const freshApplyMs = performance.now() - freshApplyStart;
    const freshApplyScans = capture.count();
    const freshApplyRpc = rpc.blockQueries();
    assert.equal(freshObs.state, "running", "the first start waits for its public address");
    assert.ok(upstreamRequests >= 6, `expected >= 6 upstream probes, saw ${upstreamRequests}`);
    assert.ok(freshApplyRpc >= 10, `mutable auth must still run per probe (saw ${freshApplyRpc})`);
    console.error(
      JSON.stringify({
        metric: "install-apply-fresh-6-probes",
        scans: freshApplyScans,
        upstreamProbes: upstreamRequests,
        rpcBlockQueries: freshApplyRpc,
        elapsedMs: Math.round(freshApplyMs),
      }),
    );
    assert.equal(
      freshApplyScans,
      1,
      `expected 1 scan in fresh apply with 6 probes, got ${freshApplyScans}`,
    );

    // 5. Retained apply with 1 probe must perform 1 scan (baseline: 11).
    capture.reset();
    rpc.resetCount();
    upstreamRequests = 0;
    pendingBootProbesRemaining = 0;
    const retainedApplyStart = performance.now();
    const retainedObs = await service.apply(selection);
    const retainedApplyMs = performance.now() - retainedApplyStart;
    const retainedApplyScans = capture.count();
    assert.equal(retainedObs.state, "running");
    console.error(
      JSON.stringify({
        metric: "install-apply-retained-1-probe",
        scans: retainedApplyScans,
        upstreamProbes: upstreamRequests,
        rpcBlockQueries: rpc.blockQueries(),
        elapsedMs: Math.round(retainedApplyMs),
      }),
    );
    assert.equal(
      retainedApplyScans,
      1,
      `expected 1 scan in retained apply with 1 probe, got ${retainedApplyScans}`,
    );

    // 6. service.status(selection) must perform 1 scan (baseline: 2).
    capture.reset();
    const statusObs = await service.status(selection);
    const statusScans = capture.count();
    assert.equal(statusObs.state, "running");
    console.error(JSON.stringify({ metric: "install-status", scans: statusScans }));
    assert.equal(statusScans, 1, `expected 1 scan in service.status(), got ${statusScans}`);

    // 7. service.resumeOriginal() must perform 1 scan (baseline: 11).
    capture.reset();
    const resumeStart = performance.now();
    const resumeObs = await service.resumeOriginal();
    const resumeMs = performance.now() - resumeStart;
    const resumeScans = capture.count();
    assert.equal(resumeObs?.state, "running");
    console.error(
      JSON.stringify({
        metric: "install-resume-original",
        scans: resumeScans,
        elapsedMs: Math.round(resumeMs),
      }),
    );
    assert.equal(resumeScans, 1, `expected 1 scan in service.resumeOriginal(), got ${resumeScans}`);

    // 8. Tamper on disk after operations must be detected immediately by fresh scans.
    await f.tamperFile("wizard/index.html", "TAMPERED_INSTALL\n");
    capture.reset();
    await assert.rejects(
      binder.retained(),
      /complete_release_bytes_changed/,
    );
    assert.equal(capture.count(), 1, "tampered binder.retained() must perform 1 fresh scan");

    capture.reset();
    const tamperedStatus = await service.status(selection);
    assert.equal(tamperedStatus.state, "unavailable");
    assert.equal(capture.count(), 1, "tampered service.status() must perform 1 fresh scan");

    capture.reset();
    await assert.rejects(
      service.apply(selection),
      /complete_release_bytes_changed/,
    );
    assert.equal(capture.count(), 1, "tampered service.apply() must perform 1 fresh scan");

    // 9. The running service behind the page. It polls the status while it
    // waits. That could read every file again each time, or the exception for
    // it could reach an effect, or a service without a start check could read
    // nothing at all.
    await service.shutdownService();
    await f.tamperFile("wizard/index.html", "// INERT FIXTURE: wizard/index.html\n");
    const open = async (scope?: ReturnType<typeof createInstalledArtifactVerificationScope>) => {
      const opened = await createWeb2BootstrapInstallation(bindingInputs, wizardDir, undefined, scope);
      t.after(() => opened.shutdownService().catch(() => {}));
      await opened.resumeOriginal(scope);
      return opened;
    };
    capture.reset();
    const started = await open(createInstalledArtifactVerificationScope());
    assert.equal(capture.count(), 1, "the start reads the release once");
    capture.reset();
    // The new ingress drops its first connections. The page asks again.
    const polls: string[] = [];
    while (polls.length < 6 && polls.at(-1) !== "running")
      polls.push((await started.port.status(selection)).state);
    assert.equal(polls.at(-1), "running");
    assert(polls.length > 1);
    assert.equal(capture.count(), 0, "observing compares with the check of the start");
    assert.equal((await started.port.apply(selection)).state, "running");
    assert.equal(capture.count(), 1, "apply keeps its own full check");
    await f.tamperFile("wizard/index.html", "TAMPERED_AFTER_START\n");
    capture.reset();
    await assert.rejects(started.port.status(selection), /complete_release_bytes_changed/);
    assert.equal(capture.count(), 1, "a moved file makes observing read the release");
    capture.reset();
    await assert.rejects(started.port.apply(selection), /complete_release_bytes_changed/);
    assert.equal(capture.count(), 1);
    await started.shutdownService();

    await f.tamperFile("wizard/index.html", "// INERT FIXTURE: wizard/index.html\n");
    const unchecked = await open();
    capture.reset();
    await unchecked.port.status(selection);
    assert.equal(capture.count(), 1, "without a start check, observing reads the release");
  },
);
