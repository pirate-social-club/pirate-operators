import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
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
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeFunctionData,
  http,
  keccak256,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createWizardServer } from "../apps/community-wizard/server/http.ts";
import { web2Wire } from "../apps/community-wizard/server/web2-journal.ts";
import { requireWeb2ActivationCommunity } from "../apps/community-wizard/server/web2-activation-community.ts";
import { createWeb2ActivationSetup } from "../apps/community-wizard/server/web2-activation-setup.ts";
import { createWeb2SigningJournal } from "../apps/community-wizard/server/web2-signing-journal.ts";
import { createWeb2Setup } from "../apps/community-wizard/server/web2-setup.ts";
import { acquireOperation, processIdentity } from "../deploy/linux/backend-state.ts";
import {
  canonicalDigest,
  evidenceId,
  readPrivateJSON,
  signRecord,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import {
  verifyWeb2BootstrapRelease,
  type FullRelease,
  type Web2BootstrapRelease,
} from "../deploy/linux/installed-release.ts";
import {
  createManagedKeyClient,
  startManagedKeyAgent,
  type Web2SigningAdmission,
} from "../deploy/linux/managed-key-channel.ts";
import {
  createWeb2ManagedServiceInputs,
  type InstalledWeb2ManagedServiceInputs,
} from "../deploy/linux/web2-managed-service-inputs.ts";
import { readConfirmedPendingPrivatePracticeActivation } from "../deploy/linux/web2-pending-private-practice.ts";
import { verifyWeb2PlanForSigning } from "../deploy/linux/web2-plan-signing.ts";
import {
  applyWeb2PrivatePracticeToGraph,
  buildWeb2PrivatePracticeFromPolicy,
  PRODUCTION_VERY_BRIDGE_ORIGIN,
  PRODUCTION_VERY_VERIFIER_ORIGIN,
  type Web2PrivatePracticePolicySelection,
} from "../deploy/linux/web2-private-practice-release.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import { installationMigrationSelection } from "../harness/linux-full-target/build-local-installation.ts";
import { verifyWeb2DrawingKeyCustody } from "../deploy/linux/web2-drawing-key.ts";
import { quicknetRelayOrigin, quicknetRuntimePin, web2RewardProfile } from "../packages/rewards/validation.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";
import { createProductionWeb2BootstrapInputs } from "../deploy/linux/web2-production-bootstrap.ts";
import {
  authenticateWeb2Enrollment,
  type Web2ChainAuthority,
  type Web2EnrollmentEvidence,
  type Web2HostAdmission,
  type Web2InstallPlan,
} from "../deploy/linux/web2-profile-authority.ts";
import {
  applyWeb2PolicyFeatures,
  createWeb2RuntimeBinder,
  validateWeb2PolicyFeatures,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import { requireLiveGraph, verifyWeb2LiveSecretCustody } from "../deploy/linux/web2-live-release.ts";
import { createWeb2BootstrapInstallation } from "../deploy/linux/web2-service.ts";
import {
  managedWeb2ServicesPackage,
  writeManagedWeb2ServicesPackage,
} from "../harness/managed-package.ts";
import {
  CANONICAL_CREATE2_FACTORY,
  CANONICAL_CREATE2_FACTORY_RUNTIME,
  deployCommunityActivation,
} from "../harness/megaeth/deploy-community-activation.ts";
import {
  canonical,
  CommunityError,
  hashJson,
  hashText,
} from "../packages/community/common.ts";
import {
  enrollmentTypedData,
  planDocument,
  policyDocument,
  policyHash,
  type HostedPolicy,
} from "../packages/community/hosted-enrollment.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { checkedHostedPreparation } from "../packages/community-setup/hosted-enrollment-client.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { validateWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import {
  directoryV3Abi,
  directoryV3Build,
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import { readWeb2Community } from "../packages/community/web2-directory-reader.ts";
import {
  installationPlanCommitmentTypedData,
  parseInstallationPlanCommitment,
  unsignedInstallationPlanCommitment,
} from "../packages/community/web2-installation-commitment.ts";
import { web2ApplicationReleaseBody } from "../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBody } from "../packages/community/web2-private-practice-activation.ts";
import { prepareWeb2Registration } from "../packages/community/web2-registration-chain.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { DANCE_PRIVATE_MEDIA_POLICY } from "../packages/dance/contracts.ts";
import { MAX_MEDIA_BYTES } from "../packages/community-media/validation.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import { digest } from "../packages/protocol/index.ts";
import { learningResultsV5Abi } from "../packages/protocol/generated/learning-results-v5.ts";
import {
  authenticatedManagedRegistration,
  provisionManagedPublishingInputs,
  selectionFor,
  type ManagedPublishingConfiguration,
  type ManagedPublishingRegistration,
} from "../packages/release/managed-publishing-admission.ts";
import {
  ownerGrantDigest,
  validateOwnerGrant,
  type OwnerBudgetGrant,
} from "../packages/release/owner-grant.ts";
import {
  communityFetch,
  type CommunityEnv,
} from "../services/community-application.ts";
import type { DancePrivatePolicyV2 } from "../services/dance-private-catalogue.ts";
import { preparePrivateDanceState } from "../services/dance-private-practice-state.ts";
import managedPublishingWorker from "../services/managed-publishing-worker.ts";
import type { SharedRecognitionConfiguration } from "../services/shared-recognition-configuration.ts";
import {
  applyLaunch1BaseMigrationsThroughAlchemy,
  LAUNCH1_ADMISSION_0005_SHA256,
  LAUNCH1_ADMISSION_MIGRATION_NAME,
  LAUNCH1_RECOGNITION_MIGRATION_NAME,
  LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
  runAlchemyD1Migrations,
} from "./fixtures/alchemy-d1-migrations.ts";
import { leaseDistinctLoopbackPortTriplet } from "./fixtures/distinct-loopback-ports.ts";
import { ownedManagedPackageDependencies } from "./fixtures/managed-package-dependencies.ts";
import { communityRuntime } from "./community-runtime.ts";
import { speechRepairFixture } from "./karaoke-admission-repair1-fixture.ts";

const execute = promisify(execFile);
const wizardRequire = createRequire(
  new URL("../apps/community-wizard/package.json", import.meta.url),
);

const CHAIN_ID = 6343 as const;
const adminKey =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const controllerKey =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const publisherKey =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const registrarKey =
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as Hex;
const moderatorKey =
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" as Hex;

const adminAccount = privateKeyToAccount(adminKey);
const controllerAccount = privateKeyToAccount(controllerKey);
const publisherAccount = privateKeyToAccount(publisherKey);
const registrarAccount = privateKeyToAccount(registrarKey);
const moderatorAccount = privateKeyToAccount(moderatorKey);
const recognitionSignerAccount = privateKeyToAccount(
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba" as Hex,
);

const chainDef = {
  id: CHAIN_ID,
  name: "local-web2-anvil",
  nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1"] } },
} as const;

const sha256Hex = (value: Uint8Array | string) =>
  createHash("sha256").update(value).digest("hex");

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
  const preferred = await realpath(process.env.TMPDIR ?? tmpdir());
  for (const candidate of [preferred, "/media/t42/codedrive/tmp", "/tmp"]) {
    try {
      const resolved = await realpath(candidate);
      if (!(await hasAmbientCheckoutOrModules(resolved))) return resolved;
    } catch {
      /* Try next candidate. */
    }
  }
  return preferred;
}

async function restoreWritable(root: string) {
  async function walk(directory: string) {
    await chmod(directory, 0o700).catch(() => {});
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(
      () => [],
    )) {
      const target = join(directory, entry.name);
      if (entry.isDirectory()) await walk(target);
      // chmod follows links, and some lead out of the test directory.
      else if (!entry.isSymbolicLink()) await chmod(target, 0o600).catch(() => {});
    }
  }
  await walk(root);
}

async function pickFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      s.close(() =>
        resolve(typeof addr === "object" && addr ? addr.port : 0),
      );
    });
  });
}

async function startAnvil(chainId = CHAIN_ID) {
  const anvilPort = await pickFreePort();
  const rawRpcUrl = `http://127.0.0.1:${anvilPort}`;
  const startTs = Math.floor(Date.now() / 1000) - 120;
  const child = spawn(
    "anvil",
    [
      "--port",
      String(anvilPort),
      "--chain-id",
      String(chainId),
      "--timestamp",
      String(startTs),
      "--silent",
    ],
    { stdio: "ignore" },
  );
  const rpc = async (method: string, params: unknown[] = []) => {
    const res = await fetch(rawRpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const json = (await res.json()) as {
      result?: unknown;
      error?: { message: string };
    };
    if (json.error) throw new Error(json.error.message);
    return json.result;
  };
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      if (await rpc("eth_chainId")) break;
    } catch {}
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error("anvil_start_timeout");
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  // Expose the same frozen safe head to the Wizard and every host RPC client.
  let safeTag = "latest";
  // A provider that has forgotten one receipt.
  const forgotten = { hash: undefined as Hex | undefined, reads: 0 };
  // A provider that has blocks and receipts, but not yet the events from here on.
  const unindexed = { from: undefined as bigint | undefined, answers: 0 };
  // A network that accepts nothing. It keeps what it was offered.
  const offline = { on: false, offered: [] as Hex[] };
  const proxy = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks)
        .toString("utf8")
        .replaceAll('"safe"', JSON.stringify(safeTag));
      if (forgotten.hash && body.includes("eth_getTransactionReceipt") && body.includes(forgotten.hash)) {
        forgotten.reads++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(body).id, result: null }));
        return;
      }
      if (offline.on && body.includes("eth_sendRawTransaction")) {
        const { id, params } = JSON.parse(body) as { id: number; params: [Hex] };
        offline.offered.push(params[0]);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "offline" } }));
        return;
      }
      const hideFrom = body.includes("eth_getLogs") && unindexed.answers > 0 ? unindexed.from : undefined;
      if (hideFrom !== undefined) unindexed.answers--;
      void fetch(rawRpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      })
        .then(async (up) => {
          let buf = Buffer.from(await up.arrayBuffer());
          if (hideFrom !== undefined) {
            const answer = JSON.parse(buf.toString("utf8")) as { result: { blockNumber: Hex }[] };
            answer.result = answer.result.filter((log) => BigInt(log.blockNumber) < hideFrom);
            buf = Buffer.from(JSON.stringify(answer));
          }
          res.writeHead(up.status, {
            "content-type": up.headers.get("content-type") ?? "application/json",
          });
          res.end(buf);
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(502);
          res.end("rpc proxy error");
        });
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyAddr = proxy.address();
  assert(proxyAddr && typeof proxyAddr === "object");
  const rpcUrl = `http://127.0.0.1:${proxyAddr.port}`;
  return {
    rpcUrl,
    rpc,
    forgotten,
    unindexed,
    offline,
    freezeSafe(freeze: boolean | bigint) {
      safeTag = freeze === false ? "latest" : `0x${(freeze === true ? 0n : freeze).toString(16)}`;
    },
    async mineSync(blocks = 2) {
      for (let i = 0; i < blocks; i++) {
        await rpc("evm_mine", []);
      }
    },
    async close() {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 2000);
      });
    },
  };
}

async function loadFoundryArtifact(relPath: string) {
  return JSON.parse(await readFile(relPath, "utf8")) as {
    abi: Abi;
    bytecode: { object: Hex };
  };
}

async function makeSelfSignedCert(dir: string, name: string, cn: string) {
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
      `/CN=${cn}`,
      "-addext",
      `subjectAltName=DNS:${cn}`,
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { timeout: 10_000, maxBuffer: 65536 },
  );
  return {
    keyPath,
    certPath,
    key: await readFile(keyPath),
    cert: await readFile(certPath),
  };
}

async function applySqlFile(db: D1Database, path: string) {
  const owned = createRequire(
    wizardRequire.resolve("@alchemy.run/cloudflare/D1/Database"),
  );
  const parser = await import(
    pathToFileURL(owned.resolve("@alchemy.run/sql/SqlFile")).href
  );
  const statements: string[] = parser.splitSqliteStatements(
    await readFile(path, "utf8"),
  );
  await db.batch(statements.map((statement) => db.prepare(statement)));
}

async function createHttpIpfsGateway() {
  const store = new Map<string, Uint8Array>();
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/ipfs/")) {
      const cid = url.pathname.slice("/ipfs/".length);
      const bytes = store.get(cid);
      if (bytes) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(bytes);
        return;
      }
    }
    res.writeHead(404).end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    put(uri: string, bytes: Uint8Array) {
      assert(uri.startsWith("ipfs://"));
      store.set(uri.slice("ipfs://".length), new Uint8Array(bytes));
    },
    async send(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/ipfs/")) {
        const cid = url.pathname.slice("/ipfs/".length);
        const bytes = store.get(cid);
        if (bytes) {
          return new Response(new Uint8Array(bytes), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return new Response("not found", { status: 404 });
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function createMinimalBootstrap(
  work: string,
  trust: TrustAnchor,
  pkcs8: Buffer,
  selection?: ReturnType<typeof buildWeb2PrivatePracticeFromPolicy>["migrations"] & { liveSwarm?: boolean; livePaid?: boolean },
  omitFromPlan?: "0029_live.sql" | "0030_quicknet.sql" | "0031_live_paid_orders.sql" | "0032_drawing_sender.sql",
) {
  const releaseRoot = join(work, "release");
  await mkdir(join(releaseRoot, "toolchain/node_modules/tsx/dist"), {
    recursive: true,
  });
  await mkdir(join(releaseRoot, "source/deploy/linux"), { recursive: true });
  await mkdir(join(releaseRoot, "source/packages/community"), {
    recursive: true,
  });
  await mkdir(join(releaseRoot, "source/services"), { recursive: true });
  await mkdir(join(releaseRoot, "wizard"), { recursive: true });
  const requiredFiles: Record<string, string> = {
    "toolchain/node": "#!/bin/sh\n",
    "toolchain/node_modules/tsx/package.json": JSON.stringify({
      name: "tsx",
      version: "4.20.6",
    }),
    "toolchain/node_modules/tsx/dist/loader.mjs": "export {};\n",
    "source/backend.ts": "export {};\n",
    "source/package.json": JSON.stringify({ type: "module" }),
    "source/deploy/linux/local-install-main.ts": "export {};\n",
    "source/deploy/linux/local-installation.ts": "export {};\n",
    "source/deploy/linux/web2-local-installation.ts": "export {};\n",
    "source/deploy/linux/web2-launch.ts": "export {};\n",
    "source/deploy/linux/web2-service.ts": "export {};\n",
    "source/deploy/linux/web2-runtime-binding.ts": "export {};\n",
    "source/packages/community/web2-native-business-binding.ts": "export {};\n",
    "source/services/community-application.ts": "export {};\n",
    "source/services/linux-community.ts": "export {};\n",
    "wizard/index.html": "<!doctype html>\n",
    "application.mjs": "export default {};\n",
    "queue.mjs": "export default {};\n",
    "maintenance.mjs": "export default {};\n",
    "database.worker.js": "export default {};\n",
    "bucket.worker.js": "export default {};\n",
    "object-entry.worker.js": "export default {};\n",
    "shared.worker.js": "export default {};\n",
    "zod.worker.js": "export default {};\n",
    "assets.worker.mjs": "export default {};\n",
    "asset-index.json": "{}\n",
    "egress-policy.worker.mjs": "export default {};\n",
    "deny.worker.mjs": "export default {};\n",
    "full-gateway.worker.mjs": "export default {};\n",
    "full-startup.worker.mjs": "export default {};\n",
    "selected-handler-observer.worker.mjs": "export default {};\n",
    "maintenance.bootstrap.mjs": "export default {};\n",
    "cold-reconcile.worker.mjs": "export default {};\n",
    "operator.mjs": "export default {};\n",
    "dance-renderer.mjs": "export default {};\n",
    workerd: "workerd-placeholder\n",
    "workerd.capnp": "# capnp\n",
    "full-launch.mjs": "export {};\n",
    "migration-plan.json": "[]\n",
  };
  if (selection) {
    const dir = join(import.meta.dirname, "../apps/community-wizard/infra/migrations");
    const names = communityMigrations(await readdir(dir), selection);
    assert(names.includes("0030_quicknet.sql"));
    assert.deepEqual(names.filter(name => name.includes("_live")),
      selection.liveSwarm ? ["0029_live.sql", ...(selection.livePaid ? ["0031_live_paid_orders.sql"] : [])] : []);
    if (selection.liveSwarm) {
      const expected = [
        "0028_study_grader_v5.sql", "0029_live.sql", "0030_quicknet.sql",
        ...(selection.livePaid ? ["0031_live_paid_orders.sql"] : []),
        ...(selection.drawingSender ? ["0032_drawing_sender.sql"] : []),
        "0033_song_engagement.sql",
        "0034_song_publication_order.sql",
      ];
      assert.deepEqual(names.slice(-expected.length), expected);
    }
    const { stdout } = await execute("/usr/bin/python3", ["-B",
      join(import.meta.dirname, "../deploy/linux/split-migrations.py"), dir, JSON.stringify(names),
    ], { maxBuffer: 2 * 1024 ** 2 });
    const migrations = JSON.parse(stdout) as { name: string; sql: string; sha256: string }[];
    assert.deepEqual(migrations.map(row => row.name), names);
    await mkdir(join(releaseRoot, "sql"));
    for (const row of migrations) requiredFiles["sql/" + row.name] = row.sql;
    if (omitFromPlan) {
      const i = migrations.findIndex(row => row.name === omitFromPlan);
      assert(i >= 0);
      migrations.splice(i, 1);
    }
    const files = Object.fromEntries(Object.entries(requiredFiles)
      .filter(([name]) => name !== "migration-plan.json")
      .map(([name, body]) => [name, sha256Hex(body)]));
    const sourceHashes = Object.fromEntries(Object.entries(files)
      .filter(([name]) => name.startsWith("source/"))
      .map(([name, sha]) => [name.slice(7), sha]));
    const releaseSha256 = sha256Hex(JSON.stringify({
      sourceHashes, files, migrations: migrations.map(({ name, sha256 }) => ({ name, sha256 })),
    }));
    requiredFiles["migration-plan.json"] = JSON.stringify({
      schema: "pirate.linux-migration-plan/1", qualificationOnly: true, releaseSha256, migrations,
    });
  }
  const files: Record<string, string> = {};
  const sourceHashes: Record<string, string> = {};
  for (const [rel, content] of Object.entries(requiredFiles)) {
    const full = join(releaseRoot, rel);
    await writeFile(full, content, { mode: 0o444 });
    const sha = sha256Hex(content);
    files[rel] = sha;
    if (rel.startsWith("source/")) sourceHashes[rel.slice(7)] = sha;
  }
  for (const dir of [
    ...(selection ? ["sql"] : []),
    "toolchain/node_modules/tsx/dist",
    "toolchain/node_modules/tsx",
    "toolchain/node_modules",
    "toolchain",
    "source/deploy/linux",
    "source/deploy",
    "source/packages/community",
    "source/packages",
    "source/services",
    "source",
    "wizard",
    "",
  ]) {
    await chmod(join(releaseRoot, dir), 0o555);
  }
  const realReleaseRoot = await realpath(releaseRoot);
  const body: Web2BootstrapRelease = {
    schema: "pirate.linux-web2-bootstrap-release/1",
    sourceHead: "a".repeat(40),
    sourceTree: "b".repeat(40),
    root: realReleaseRoot,
    sourceRoot: join(realReleaseRoot, "source"),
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
    imageId: "sha256:" + "c".repeat(64),
  };
  const signed = signRecord(body, trust, pkcs8);
  const bootstrapFile = join(work, "bootstrap-record.json");
  await writeFile(bootstrapFile, canonical(signed) + "\n", { mode: 0o600 });
  return { body, signed, file: bootstrapFile };
}

async function deployChainAndCommunity(
  anvil: Awaited<ReturnType<typeof startAnvil>>,
  ipfs: Awaited<ReturnType<typeof createHttpIpfsGateway>>,
  options: { origin: string; name: string; managedOrigin: string },
) {
  const client = createPublicClient({
    chain: chainDef,
    transport: http(anvil.rpcUrl),
  });
  const adminWallet = createWalletClient({
    account: adminAccount,
    chain: chainDef,
    transport: http(anvil.rpcUrl),
  });
  const registrarWallet = createWalletClient({
    account: registrarAccount,
    chain: chainDef,
    transport: http(anvil.rpcUrl),
  });
  const controllerWallet = createWalletClient({
    account: controllerAccount,
    chain: chainDef,
    transport: http(anvil.rpcUrl),
  });

  await anvil.rpc("anvil_setCode", [
    CANONICAL_CREATE2_FACTORY,
    CANONICAL_CREATE2_FACTORY_RUNTIME,
  ]);

  const dirArt = await loadFoundryArtifact(
    "out/CommunityDirectoryV3.sol/CommunityDirectoryV3.json",
  );
  const postsArt = await loadFoundryArtifact(
    "out/CommunityPostsV1.sol/CommunityPostsV1.json",
  );
  const dirHash = await adminWallet.deployContract({
    abi: dirArt.abi,
    bytecode: dirArt.bytecode.object,
    args: [adminAccount.address],
  });
  const dirReceipt = await client.waitForTransactionReceipt({ hash: dirHash });
  const directory = dirReceipt.contractAddress!.toLowerCase() as Address;

  const postsHash = await adminWallet.deployContract({
    abi: postsArt.abi,
    bytecode: postsArt.bytecode.object,
    args: [directory],
  });
  const postsReceipt = await client.waitForTransactionReceipt({
    hash: postsHash,
  });
  const posts = postsReceipt.contractAddress!.toLowerCase() as Address;

  const blockNow = (await client.getBlock()).timestamp;
  const regCfgHash = await adminWallet.sendTransaction({
    to: directory,
    data: encodeFunctionData({
      abi: dirArt.abi,
      functionName: "configureRegistrar",
      args: [registrarAccount.address, blockNow + 86_400n, 10n, 0n],
    }),
  });
  await client.waitForTransactionReceipt({ hash: regCfgHash });

  const dirCodeHash = keccak256((await client.getCode({ address: directory }))!);
  const postsCodeHash = keccak256((await client.getCode({ address: posts }))!);

  const communityKey =
    "0x3333333333333333333333333333333333333333333333333333333333333333" as Hex;
  const installationId =
    "0x4444444444444444444444444444444444444444444444444444444444444444" as Hex;
  const communityId = directoryInstanceId(CHAIN_ID, communityKey);

  const activation = await deployCommunityActivation({
    rpcUrl: anvil.rpcUrl,
    privateKey: adminKey,
    directory,
    posts,
    communityKey,
    dryRun: false,
  });
  assert(activation.source, "deployCommunityActivation must emit dance canonical source");
  const learningResults = activation.learningRecords.address.toLowerCase() as Address;
  const danceVerdicts = activation.danceVerdicts.address.toLowerCase() as Address;

  const recognitionNamespace = hashText("branch-b-recognition-namespace");
  const recognitionBinding = {
    schema: "pirate.managed-recognition-binding/1" as const,
    namespace: recognitionNamespace,
    catalogOrigin: "https://api-v2.acrcloud.com",
    bucketId: "123",
    projectId: "branch-b-fixture-project",
    identifyHost: "identify-eu-west-1.acrcloud.com",
    accessKeySha256: hashJson({ accessKey: "branch-b-fixture-key" }),
    associationEvidenceSha256: hashText("branch-b-provider-association"),
  };
  const recognitionBody = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: recognitionNamespace,
    origin: "https://recognition.web2.example",
    signer: recognitionSignerAccount.address.toLowerCase() as Address,
    providerBindingSha256: hashJson(recognitionBinding),
  };
  const configRev1 = {
    schema: "pirate.community-config/4" as const,
    chainId: CHAIN_ID,
    directory,
    communityKey,
    communityId,
    installationId,
    controller: controllerAccount.address.toLowerCase() as Address,
    publisher: publisherAccount.address.toLowerCase() as Address,
    configurationRevision: 1,
    postsContract: posts,
    operatorPayments: zeroAddress,
    learningRecords: zeroAddress,
    app: { label: options.name, origin: options.origin },
    feed: { signingKeyId: "pub-1", endpoint: `${options.origin}/api/feed` },
    policies: {
      admission: {
        version: CATALOG_OWNER_POLICY_VERSION,
        sha256: CATALOG_OWNER_POLICY_HASH,
      },
      moderationSigner: moderatorAccount.address.toLowerCase() as Address,
      recognition: {
        ...recognitionBody,
        sha256: hashJson(recognitionBody),
      },
    },
    publisherRevocations: [],
  };
  const rev1Bytes = new TextEncoder().encode(canonical(configRev1));
  const rev1Pin = await preparePin(rev1Bytes, "application/json");
  ipfs.put(rev1Pin.uri, rev1Bytes);

  const directoryProfile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: CHAIN_ID,
    directory,
    directoryCodeHash: dirCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: "a".repeat(40),
    deploymentBlock: dirReceipt.blockNumber,
    communityKey,
    communityId,
    installationId,
  });
  const regPlan = prepareWeb2Registration(
    parseWeb2ProfileDocument(directoryProfile),
    configRev1,
    rev1Pin.uri,
    registrarAccount.address.toLowerCase() as Address,
    1n,
  );
  const beforeRegistration = await anvil.rpc("evm_snapshot", []);
  const regTxHash = await registrarWallet.sendTransaction({
    to: directory,
    data: regPlan.data,
    type: "eip1559",
  });
  const regReceipt = await client.waitForTransactionReceipt({
    hash: regTxHash,
  });
  assert.equal(regReceipt.status, "success");
  const rawRegTx = await anvil.rpc("eth_getRawTransactionByHash", [regTxHash]);
  assert(typeof rawRegTx === "string" && rawRegTx.startsWith("0x"));
  await anvil.mineSync(3);

  const nowSec = Math.floor(Date.now() / 1000);
  const enrollmentId = hashText(`hosted-enrollment:${regPlan.commitment}`);
  const notice = "Branch B operator notice";
  const hostedPolicy: HostedPolicy = {
    schema: "pirate.hosted-enrollment-policy/1",
    pilotId: "branch-b-pilot",
    serviceOrigin: "https://hosted.example",
    deployment: {
      schema: "pirate.web2-directory/3",
      chainId: CHAIN_ID,
      directory,
      directoryCodeHash: dirCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "a".repeat(40),
      deploymentBlock: dirReceipt.blockNumber,
    },
    registrar: registrarAccount.address.toLowerCase() as Address,
    funder: adminAccount.address.toLowerCase() as Address,
    registrarRevision: "1",
    noticeSha256: hashText(notice),
    inviteMaxSeconds: 3600,
    challengeSeconds: 1800,
    maxSafeBlockAgeSeconds: 600,
    broadcastRetrySeconds: 10,
    maxBroadcastAttempts: 3,
    registrationGas: "3000000",
    topupGas: "50000",
    maxFeePerGas: "1000000",
    maxPriorityFeePerGas: "1",
    extraFeeCeiling: "0",
    extraFeeField: "none",
    globalCeiling: "1000000000000000000",
    communityCeiling: "100000000000000000",
    recipientCeiling: "100000000000000000",
    controllerInitialWei: "0",
    publisherInitialWei: "0",
  };

  const enrollmentRecord = {
    schema: "pirate.hosted-enrollment/1" as const,
    id: enrollmentId,
    policyHash: policyHash(hostedPolicy),
    inviteId: null,
    allowanceId: null,
    noticeSha256: hostedPolicy.noticeSha256,
    plan: planDocument(regPlan),
    expiresAt: nowSec + 1200,
  };
  const enrollmentTyped = enrollmentTypedData({
    ...enrollmentRecord,
    plan: regPlan,
  });
  const preparedEnrollment = checkedHostedPreparation(
    {
      schema: "pirate.hosted-enrollment/1",
      enrollmentId,
      expiresAt: enrollmentRecord.expiresAt,
      typedData: web2Wire(enrollmentTyped),
    },
    regPlan,
    hostedPolicy,
    nowSec,
  );
  const controllerSignature = await controllerAccount.signTypedData(
    enrollmentTyped as Parameters<typeof controllerAccount.signTypedData>[0],
  );

  const deployment = {
    schema: "pirate.community-deployment/2" as const,
    name: options.name,
    origin: options.origin,
    planId: regPlan.commitment.slice(2),
    postingPeriod: "weekly-v1" as const,
    rpcUrl: anvil.rpcUrl,
    ipfsGateways: [ipfs.origin],
    managedOrigin: options.managedOrigin,
    posts: {
      address: posts,
      runtimeCodeHash: postsCodeHash,
      deploymentBlock: String(postsReceipt.blockNumber),
    },
    freshness: { maxSafeBlockAgeSeconds: "600" },
    directoryProfile,
  };

  const draftInstallFirst = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: options.name,
    origin: options.origin,
    deployment,
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId,
      communityId,
      installationId,
      profile: directoryProfile,
      configurationUri: rev1Pin.uri,
      operations: [],
    },
    authorization: {
      enrollment: enrollmentRecord,
      controllerSignature,
    },
    configuration: configRev1,
  });

  const consumedOperations = [
    {
      kind: "registration" as const,
      state: "consumed" as const,
      transactionHash: regTxHash.toLowerCase() as Hex,
      receipt: {
        transactionHash: regTxHash.toLowerCase() as Hex,
        blockNumber: String(regReceipt.blockNumber),
        blockHash: regReceipt.blockHash.toLowerCase() as Hex,
      },
    },
  ];
  const draftRegistered = linuxWeb2DraftFrom({
    ...draftInstallFirst,
    enrollment: {
      ...draftInstallFirst.enrollment,
      operations: consumedOperations,
    },
  });

  const makePrivatePracticePolicy = (
    stateBase: string,
    releaseHash: Hex = digest({ release: "branch-b-test" }),
  ): Web2PrivatePracticePolicySelection => ({
    schema: "pirate.web2-private-practice-policy/1",
    learning: {
      study: true,
      karaoke: true,
      contract: learningResults,
      releaseHash,
      speechAdmission: {
        keyGeneration: "gen-1",
        dailyUnits: 50,
        websiteStudyReservedUnits: 10,
        telegramTrialUnits: 0,
      },
      speechBudget: { service: "operator", className: "SpeechBudget" },
      karaokeOperator: {
        service: "operator",
        stateRoot: join(stateBase, "operator"),
        address: controllerAccount.address.toLowerCase() as Address,
        issuerAddress: publisherAccount.address.toLowerCase() as Address,
        communityAddress: controllerAccount.address.toLowerCase() as Address,
        paymentChainId: CHAIN_ID,
        signatureChainId: CHAIN_ID,
        paymentToken: "0x0000000000000000000000000000000000000001" as Address,
        rpcUrl: anvil.rpcUrl,
        signerKeyFile: join(stateBase, "karaoke.key"),
        operatorKeyFile: join(stateBase, "operator.key"),
        quoteValidFrom: nowSec - 600,
        quoteValidUntil: nowSec + 86_400,
      },
    },
    dance: {
      policy: {
        version: "pirate.dance-private-policy/2",
        configurationRevision: 2,
        rulesEpoch: 0,
        mediaEpoch: 0,
        captureTtlMs: 600_000,
        consent: {
          version: "private-review-v2",
          termsHash: hashText("Private practice and review terms."),
          publicityPolicyHash: hashText("unit-publicity/2"),
          text: "Private practice and review terms.",
          admission: "admitted",
        },
        rulesDocument: "private-rules-v2",
        rubricText: "Stay on rhythm for the 7-second interval.",
        mediaPolicyDocument: canonical(DANCE_PRIVATE_MEDIA_POLICY),
      },
      source: activation.source!,
      rendererService: "dance-renderer",
      rendererStateRoot: join(stateBase, "dance-renderer"),
      publisherKeyFile: join(stateBase, "dance-pub.key"),
    },
  });

  const chain: Web2ChainAuthority = {
    client,
    send: ipfs.send,
    now: () => BigInt(Math.floor(Date.now() / 1000)),
    maxSafeBlockAgeSeconds: 600n,
    deployment: policyDocument(hostedPolicy).deployment,
    registrar: registrarAccount.address.toLowerCase() as Address,
    registrarRevision: 1n,
  };

  return {
    client,
    adminWallet,
    registrarWallet,
    controllerWallet,
    directory,
    posts,
    dirCodeHash,
    postsCodeHash,
    communityKey,
    communityId,
    installationId,
    learningResults,
    danceVerdicts,
    activation,
    configRev1,
    recognitionBinding,
    rev1Pin,
    directoryProfile,
    regPlan,
    beforeRegistration,
    regTxHash: regTxHash.toLowerCase() as Hex,
    regReceipt,
    rawRegTx: rawRegTx as Hex,
    notice,
    hostedPolicy,
    enrollmentId,
    enrollmentRecord,
    enrollmentTyped,
    preparedEnrollment,
    controllerSignature,
    deployment,
    draftInstallFirst,
    draftRegistered,
    makePrivatePracticePolicy,
    chain,
  };
}

function makeEd25519Issuer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId: sha256Hex(publicKey.export({ format: "der", type: "spki" })),
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  return { trust, pkcs8 };
}

async function createFakeDocker(
  root: string,
  opts: {
    installationId: string;
    daemonId: string;
    networkId: string;
    containerName: string;
    imageId: string;
    mounts: Array<{ source: string; target: string; readOnly: boolean }>;
    argv: string[];
    user: string;
    hookUrl?: string;
  },
) {
  const statePath = join(root, "fake-docker-state.json");
  const configObj = {
    Image: opts.imageId,
    User: opts.user,
    Hostname: opts.containerName,
    Labels: {
      "io.pirate.installation": opts.installationId,
      "io.pirate.resource": "application",
    },
    Entrypoint: [opts.argv[0]],
    Cmd: opts.argv.slice(1),
  };
  const configurationDigest = canonicalDigest(configObj);
  await writeFile(
    statePath,
    JSON.stringify({
      exists: false,
      running: false,
      containerId: null,
      starts: 0,
      stops: 0,
    }),
    { mode: 0o600 },
  );
  const scriptPath = join(root, "fake-docker.mjs");
  const script = `#!${process.execPath}
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";

const STATE = ${JSON.stringify(statePath)};
const SPEC = ${JSON.stringify({ ...opts, configObj })};
const args = process.argv.slice(2);
let i = 0;
while (i < args.length && (args[i] === "--host" || args[i] === "--config")) i += 2;
const cmd = args.slice(i);
const load = () => JSON.parse(readFileSync(STATE, "utf8"));
// Written beside it and renamed, so nobody reads half a file.
const save = (s) => {
  const next = STATE + "." + process.pid;
  writeFileSync(next, JSON.stringify(s, null, 2) + "\\n", { mode: 0o600 });
  renameSync(next, STATE);
};

const rowFor = (s) => ({
  Id: s.containerId,
  Name: "/" + SPEC.containerName,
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
    Status: s.running ? "running" : "created",
    Running: s.running,
    Paused: false,
    Restarting: false,
    Dead: false,
    Pid: s.running ? ${process.pid} : 0,
    ExitCode: 0,
    StartedAt: s.startedAt || new Date().toISOString(),
  },
});

if (cmd[0] === "info") {
  process.stdout.write(JSON.stringify({
    ID: SPEC.daemonId, Name: hostname(), OSType: "linux", Architecture: "x86_64",
    ServerVersion: "27.0.0", KernelVersion: "6.8.0", Driver: "overlay2", CgroupVersion: "2",
  }));
} else if (cmd[0] === "network" && cmd[1] === "inspect") {
  process.stdout.write(JSON.stringify([{ Id: SPEC.networkId, Driver: "bridge", Scope: "local" }]));
} else if (cmd[0] === "container" && cmd[1] === "ls") {
  const s = load();
  process.stdout.write(s.exists && s.containerId ? s.containerId + "\\n" : "");
} else if (cmd[0] === "container" && cmd[1] === "create") {
  const s = load();
  s.exists = true;
  s.running = false;
  s.containerId = randomBytes(32).toString("hex");
  save(s);
  process.stdout.write(s.containerId + "\\n");
} else if (cmd[0] === "container" && cmd[1] === "start") {
  const s = load();
  s.running = true;
  s.starts = (s.starts || 0) + 1;
  s.startedAt = new Date().toISOString();
  save(s);
  if (SPEC.hookUrl) { await fetch(SPEC.hookUrl + "/start", { method: "POST" }); }
  process.stdout.write(s.containerId + "\\n");
} else if (cmd[0] === "container" && cmd[1] === "stop") {
  const s = load();
  s.running = false;
  s.stops = (s.stops || 0) + 1;
  save(s);
  if (SPEC.hookUrl) { await fetch(SPEC.hookUrl + "/stop", { method: "POST" }); }
  process.stdout.write(s.containerId + "\\n");
} else if (cmd[0] === "inspect") {
  const s = load();
  if (!s.exists) { process.exit(1); }
  const hasFormat = cmd.includes("--format");
  const row = rowFor(s);
  process.stdout.write(hasFormat ? JSON.stringify(row) + "\\n" : JSON.stringify([row]) + "\\n");
} else {
  process.stderr.write("unsupported: " + cmd.join(" ") + "\\n");
  process.exit(1);
}
`;
  await writeFile(scriptPath, script, { mode: 0o700 });
  const resolved = await realpath(scriptPath);
  const sha256 = sha256Hex(await readFile(resolved));
  return {
    docker: resolved,
    dockerSha256: sha256,
    configurationDigest,
  };
}

async function createFakeCaddy(
  root: string,
  opts: {
    ingressKeyPath: string;
    ingressCertPath: string;
    httpsPort: number;
    upstreamPort: number;
    upstreamCaPath: string;
    expectedHost: string;
  },
) {
  const scriptPath = join(root, "fake-caddy.mjs");
  const script = `#!${process.execPath}
import { readFileSync } from "node:fs";
import { createServer, request as httpsRequest } from "node:https";
const key = readFileSync(${JSON.stringify(opts.ingressKeyPath)});
const cert = readFileSync(${JSON.stringify(opts.ingressCertPath)});
const ca = readFileSync(${JSON.stringify(opts.upstreamCaPath)});
const server = createServer({ key, cert }, (req, res) => {
  if (req.headers.host !== ${JSON.stringify(opts.expectedHost)}) {
    res.writeHead(421).end("wrong host");
    return;
  }
  const forward = httpsRequest({
    hostname: "127.0.0.1", port: ${opts.upstreamPort}, servername: "upstream.test", ca,
    method: req.method, path: req.url, headers: { host: ${JSON.stringify(opts.expectedHost)} }, timeout: 15000,
  }, (up) => { res.writeHead(up.statusCode ?? 502, up.headers); up.pipe(res); });
  forward.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end("upstream error"); });
  req.pipe(forward);
});
server.listen(${opts.httpsPort}, "127.0.0.1");
const stop = () => { server.closeAllConnections(); server.close(() => process.exit(0)); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;
  await writeFile(scriptPath, script, { mode: 0o700 });
  const resolved = await realpath(scriptPath);
  return {
    executable: resolved,
    executableSha256: sha256Hex(await readFile(resolved)),
  };
}

const quicknetPin = "6e9a13bd6c7e98ceccf58b3e72428b22dde74903c83a397d08a93cbd3b030627";
const livePin = "e542a5b0eca1c5734a0b4bacccdde3153eff23884b21c45e9b0a7effe7c9e936";

const paidPin = "0fa100bde40788c658688a46a1caa6e74d8b38b7f50a4dd0318262ebbecb29f9";
const songPin = "87f4d32de6ef01fdff485b44d653598d69c4d6526e289689f782d370aa57e1de";
const orderPin = "7d70bc927955c585b1c5e6ac932f249156d80391a5b598212cd05bded6524987";
const drawingPin = "f92af483254919e72f6c7814fe9d2a551fbd1afcb92a3f27fc600ba3ee96fc07";
// Public throwaway constant. It is never provisioned, funded or used to send.
const drawingTestKey = hashText("pirate install drawing sender public test constant");
async function checkFreshLiveQuicknetLedger(release: Web2BootstrapRelease, paid: boolean, drawing: boolean) {
  const bytes = await readFile(join(release.root, "migration-plan.json"));
  assert.equal(sha256Hex(bytes), release.files["migration-plan.json"]);
  const plan = JSON.parse(bytes.toString("utf8")) as {
    releaseSha256: string;
    migrations: { name: string; sha256: string; sql: string; statements: string[] }[];
  };
  assert.match(plan.releaseSha256, /^[a-f0-9]{64}$/);
  for (const [name, pin] of [
    ["0029_live.sql", livePin],
    ["0030_quicknet.sql", quicknetPin],
    ...(paid ? [["0031_live_paid_orders.sql", paidPin] as const] : []),
    ...(drawing ? [["0032_drawing_sender.sql", drawingPin] as const] : []),
    ["0033_song_engagement.sql", songPin],
    ["0034_song_publication_order.sql", orderPin],
  ] as const) {
    const matches = plan.migrations.filter(row => row.name === name);
    assert.equal(matches.length, 1);
    const row = matches[0]!;
    assert.equal(row.sha256, pin);
    assert.equal(sha256Hex(row.sql), pin);
    assert.equal(row.statements.join(""), row.sql);
    assert.equal(release.files["sql/" + name], pin);
    assert.equal(sha256Hex(await readFile(join(release.root, "sql", name))), pin);
  }

  // Apply the signed numbered migrations in a fresh local DB before Approval 4.
  const mf = new Miniflare({
    modules: true,
    scriptPath: join(import.meta.dirname, "../deploy/linux/maintenance.worker.mjs"),
    compatibilityDate: "2026-08-06",
    bindings: { MIGRATION_PLAN_JSON: bytes.toString("utf8") },
    d1Databases: ["DB"],
    r2Buckets: ["MEDIA"],
    outboundService: () => { throw new Error("unexpected migration egress"); },
  });
  try {
    const result = await mf.dispatchFetch("http://localhost/initialize", { method: "POST" });
    assert.equal(result.status, 200, await result.text());
    const db = await mf.getD1Database("DB");
    const { results } = await db.prepare(
      "SELECT ordinal, name, sha256, release_sha256 FROM _pirate_linux_migrations ORDER BY ordinal",
    ).all<{ ordinal: number; name: string; sha256: string; release_sha256: string }>();
    assert.deepEqual(results, plan.migrations.map(({ name, sha256 }, index) => ({
      ordinal: index + 1, name, sha256, release_sha256: plan.releaseSha256,
    })));
    assert.deepEqual(results.slice(-4 - Number(paid) - Number(drawing)).map(row => [row.name, row.sha256]), [
      ["0029_live.sql", livePin],
      ["0030_quicknet.sql", quicknetPin],
      ...(paid ? [["0031_live_paid_orders.sql", paidPin]] : []),
      ...(drawing ? [["0032_drawing_sender.sql", drawingPin]] : []),
      ["0033_song_engagement.sql", songPin],
      ["0034_song_publication_order.sql", orderPin],
    ]);
    assert.equal(!!await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='live_paid_orders'").first(), paid);
    assert.equal(!!await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='reward_drawing_intents'").first(), drawing);
  } finally {
    await mf.dispose();
  }
}

for (const [quicknet, live, paid, drawing, emptySlot] of [
  [false, false, false, false, false], [false, false, false, false, true],
  [true, false, false, false, false], [true, true, false, false, false],
  [true, true, true, false, false], [true, true, true, true, false],
] as const) test(
  emptySlot ? "stalled safe permits first Approval 4 with an empty private activation slot" :
  drawing ? "fresh generation-1 paid remote Live and a service-held drawing sender survive signed install-first Approval 4" :
  paid ? "fresh generation-1 Quicknet and paid remote Live survive signed install-first Approval 4" :
  live ? "fresh generation-1 Quicknet and Live survive signed install-first Approval 4" :
  quicknet ? "fresh generation-1 Quicknet selection survives signed install-first Approval 4" :
  "install-first and register-first Approval 4 reconcile with createProductionWeb2BootstrapInputs and coded HTTP errors",
  { timeout: 90_000 },
  async (t) => {
    const baseTmp = await releaseSafeTempRoot();
    const work = await mkdtemp(join(baseTmp, "web2-a4-reconcile-"));
    t.after(async () => {
      await restoreWritable(work);
      await rm(work, { recursive: true, force: true });
    });

    const ipfs = await createHttpIpfsGateway();
    t.after(() => ipfs.close());
    const anvil = await startAnvil();
    t.after(() => anvil.close());

    const origin = "https://install-first.web2.example";
    const ctx = await deployChainAndCommunity(anvil, ipfs, {
      origin,
      name: "Install First Community",
      managedOrigin: "https://managed.web2.example",
    });
    const { trust, pkcs8 } = makeEd25519Issuer();
    const stateBase = join(work, "state");
    const durableScope = "a".repeat(64);
    const template = ctx.makePrivatePracticePolicy(stateBase);
    const allowedOrigins = [origin];
    if (quicknet) {
      assert(template.learning);
      const operator = template.learning.karaokeOperator;
      assert(operator.issuerAddress);
      // Test policy data only. The installation adapter below never starts a provider.
      template.rewards = { profile: {
        ...rewardTestProfile,
        programId: hashText("fresh-install-approval-4-quicknet/1"),
        resultSourceHash: hashJson({
          schema: "pirate.quicknet-karaoke-operator/1", chainId: 6343,
          operator: operator.address, issuer: operator.issuerAddress,
          contract: template.learning.contract, token: operator.paymentToken,
        }),
        mode: "quicknet-6343", ticketWallet: "",
        token: operator.paymentToken.toLowerCase(), rpcUrl: "https://carrot.megaeth.com/rpc",
        quicknet: {
          numerator: "1", denominator: "2", prizeAtomic: "500",
          delayMs: 600_000, sealMarginMs: 60_000, verifierCodeHash: quicknetRuntimePin,
        },
        ...(drawing && { drawingWallet: privateKeyToAccount(drawingTestKey).address.toLowerCase() }),
      }, ...(drawing && { drawingKeyFile: join(stateBase, "drawing.key") }) };
      allowedOrigins.push(new URL(template.rewards.profile.rpcUrl).origin, quicknetRelayOrigin,
        PRODUCTION_VERY_BRIDGE_ORIGIN, PRODUCTION_VERY_VERIFIER_ORIGIN);
    }
    const liveSelection = live ? {
      schema: "pirate.web2-live-policy/1",
      enabled: true,
      hostWallet: ctx.configRev1.controller,
      swarmNodeUrl: "https://swarm-node.example",
      swarmGatewayUrl: "https://swarm-gateway.example",
      ...(paid ? {
        paidOwner: "0x" + "71".repeat(20),
        gnosisRpcUrls: ["https://reader-one.example", "https://reader-two.example"] as const,
        nodeAuthTokenFile: join(stateBase, "writer.token"),
      } : { postageBatchId: hashText("fresh-approval-4-live").slice(2) }),
      feedKeyFile: join(stateBase, "live-feed.key"),
    } as const : undefined;
    if (liveSelection) allowedOrigins.push(new URL(liveSelection.swarmNodeUrl).origin);
    if (liveSelection && "gnosisRpcUrls" in liveSelection) allowedOrigins.push(...liveSelection.gnosisRpcUrls);
    const migrations = quicknet ? {
      ...buildWeb2PrivatePracticeFromPolicy(ctx.draftInstallFirst.deployment, durableScope, template).migrations,
      liveSwarm: live, livePaid: paid,
    } : undefined;
    if (drawing) {
      // The operator's selection file must produce exactly what the signed policy needs.
      assert.deepEqual(installationMigrationSelection({
        rewards: true, ownerPublishing: true, v4: true, rewardClosure: true, media: true, dance: true,
        quicknet: true, drawingSender: true, liveSwarm: true, livePaid: true,
        ...(migrations?.privateDance && { privateDance: true }),
      }, { profile: "web2-first-song/1", live: true }), migrations);
    }
    const bootstrap = await createMinimalBootstrap(work, trust, pkcs8, migrations);
    const runtimeBase = join(work, "runtime");
    const bindDir = join(stateBase, "bind");
    const admissionDir = join(stateBase, "admission");
    const wizardDir = join(work, "wizard");
    const controlDir = join(work, "control");
    const agentDir = join(work, "key-agent");
    const handoffDir = join(work, "key-handoff");
    const leaseDir = join(work, "lease");
    const dockerConfig = join(work, "docker-cfg");
    const dockerResources = join(work, "docker-res");
    const dockerOut = join(work, "docker-out");
    const maintDir = join(work, "maint");
    const distDir = join(work, "wizard-dist");
    for (const d of [
      stateBase,
      runtimeBase,
      bindDir,
      admissionDir,
      wizardDir,
      controlDir,
      agentDir,
      handoffDir,
      leaseDir,
      dockerConfig,
      dockerResources,
      dockerOut,
      maintDir,
      distDir,
      join(stateBase, "db"),
      join(stateBase, "obj"),
      join(stateBase, "jobs"),
      join(stateBase, "sched"),
      join(stateBase, "ready"),
      join(stateBase, "operator"),
      join(stateBase, "dance-renderer"),
    ]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
    }
    await writeFile(join(distDir, "index.html"), "<!doctype html>\n");

    const dockerSock = join(runtimeBase, "docker.sock");
    const sockSrv = createNetServer();
    await new Promise<void>((resolve) => sockSrv.listen(dockerSock, resolve));
    t.after(() => new Promise<void>((r) => sockSrv.close(() => r())));
    const dockerSockReal = await realpath(dockerSock);

    const hostInstallationId = "install-first-reconcile-1";
    const daemonId = "reconcile-daemon-1";
    const networkId = "1".repeat(64);
    const fakeDocker = await createFakeDocker(work, {
      installationId: hostInstallationId,
      daemonId,
      networkId,
      containerName: "reconcile-app",
      imageId: bootstrap.body.imageId,
      mounts: [
        { source: stateBase, target: stateBase, readOnly: false },
        { source: runtimeBase, target: runtimeBase, readOnly: false },
      ],
      argv: [
        join(bootstrap.body.root, "toolchain/node"),
        join(bootstrap.body.root, "full-launch.mjs"),
        join(bindDir, "web2-launch.json"),
      ],
      user: "1000:1000",
    });

    const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
    const hostFingerprint = canonicalDigest({
      machineId,
      daemonId,
      installationId: hostInstallationId,
      stateRoot: stateBase,
    });
    const nowMs = Date.now();
    const policyBody: Web2RuntimeBindingPolicy = {
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: bootstrap.body.artifactDigest,
      bootstrapSourceDigest: bootstrap.body.sourceDigest,
      installationId: hostInstallationId,
      generation: 1,
      issuedAt: nowMs - 60_000,
      expiresAt: nowMs + 3_600_000,
      origin,
      hostFingerprint,
      publisherCustody: {
        keyReference: "community-publisher",
        generation: 1,
        publisher: publisherAccount.address.toLowerCase(),
      },
      preassignedCommunityKey: ctx.communityKey,
      privatePracticeTemplate: template,
      ...(liveSelection && { live: liveSelection }),
      graph: {
        installationId: hostInstallationId,
        durableScope,
        releaseRoot: bootstrap.body.root,
        schemaPath: join(bootstrap.body.root, "workerd.capnp"),
        stateRoots: {
          configuration: bindDir,
          database: join(stateBase, "db"),
          objects: join(stateBase, "obj"),
          jobs: join(stateBase, "jobs"),
          scheduler: join(stateBase, "sched"),
          readiness: join(stateBase, "ready"),
        },
        socket: join(runtimeBase, "control.sock"),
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
        queueConfiguration: { scope: durableScope },
        maintenanceConfiguration: live ? {
          version: 1, scope: durableScope, name: "maintenance",
          intervalSeconds: 60, retryDelaySeconds: 30, leaseMs: 120_000,
        } : { scope: durableScope },
        allowedOrigins,
        secretBindings: [],
        listenAddress: "127.0.0.1:18443",
        tls: {
          keyFile: join(stateBase, "tls.key"),
          certificateFile: join(stateBase, "tls.crt"),
        },
        migrationPlanFile: join(bootstrap.body.root, "migration-plan.json"),
        probePlanFile: join(stateBase, "probe.json"),
        readbackKeyFile: join(stateBase, "readback.key"),
      },
      target: {
        installationId: hostInstallationId,
        daemonId,
        docker: fakeDocker.docker,
        dockerSha256: fakeDocker.dockerSha256,
        socket: dockerSockReal,
        dockerConfig,
        stateRoot: stateBase,
        resourceDirectory: dockerResources,
        outputDirectory: dockerOut,
        cwd: work,
        environment: { HOME: process.env.HOME, PATH: "/usr/bin:/bin", TZ: "UTC" },
        maintenanceDirectory: maintDir,
        allowedReadOnlyRoots: [bootstrap.body.root],
        allowedWritableRoots: [stateBase, runtimeBase],
        hostWriters: [],
        containers: [
          {
            key: "application",
            name: "reconcile-app",
            imageId: bootstrap.body.imageId,
            configurationDigest: fakeDocker.configurationDigest,
            ingress: true,
            user: "1000:1000",
            roles: ["application"],
            network: networkId,
            argv: [
              join(bootstrap.body.root, "toolchain/node"),
              join(bootstrap.body.root, "full-launch.mjs"),
              join(bindDir, "web2-launch.json"),
            ],
            ports: [{ ip: "127.0.0.1", host: 18443, container: 18443 }],
            mounts: [
              { source: stateBase, target: stateBase, readOnly: false },
              { source: runtimeBase, target: runtimeBase, readOnly: false },
            ],
          },
        ],
      },
      ingress: {
        schema: "pirate.linux-public-ingress/1",
        origin,
        upstream: "https://127.0.0.1:18443",
        upstreamServerName: "upstream.test",
        upstreamCaFile: join(stateBase, "ca.crt"),
        upstreamCaSha256: "e".repeat(64),
        executable: "/usr/bin/caddy",
        executableSha256: "f".repeat(64),
        configurationFile: join(stateBase, "Caddyfile"),
        dataDirectory: join(stateBase, "caddy"),
        httpPort: 18080,
        httpsPort: 18444,
        tls: { kind: "local-fixture-ca" },
      },
      currentAdmissionFile: join(admissionDir, "web2-host-admission.json"),
      bindingDirectory: bindDir,
      nativeRuntimeDirectory: runtimeBase,
    };
    const signedPolicy = signRecord(policyBody, trust, pkcs8);
    const policyFile = join(work, "binding-policy.json");
    await writeFile(policyFile, canonical(signedPolicy) + "\n", { mode: 0o600 });

    const targetDigest = web2TargetDigest(
      policyBody.target,
      policyBody.ingress,
      policyBody.nativeRuntimeDirectory,
    );
    const planId = "web2-" + ctx.enrollmentId.slice(2);
    const installFirstPlan: Web2InstallPlan = {
      schema: "pirate.linux-web2-install-plan/1",
      planId,
      installationId: hostInstallationId,
      durableScope,
      generation: 1,
      draft: ctx.draftInstallFirst,
      releaseArtifactDigest: bootstrap.body.artifactDigest,
      releaseSourceDigest: bootstrap.body.sourceDigest,
      targetDigest,
      hostFingerprint,
      enrollment: {
        schema: "pirate.linux-web2-installation-authorization/1",
        enrollmentId: ctx.enrollmentId,
        controller: ctx.configRev1.controller,
        enrollmentSha256: canonicalDigest(ctx.enrollmentRecord),
        expiresAt: String(ctx.enrollmentRecord.expiresAt),
        // The stalled-head case signs the initial inclusion record. The
        // three Quicknet variants retain their original settled records.
        ...(quicknet ? {
          safeBlock: String(ctx.regReceipt.blockNumber),
          safeBlockHash: ctx.regReceipt.blockHash.toLowerCase() as Hex,
        } : {
          includedBlock: String(ctx.regReceipt.blockNumber),
          includedBlockHash: ctx.regReceipt.blockHash.toLowerCase() as Hex,
        }),
        observedAt: String(Math.floor(Date.now() / 1000)),
        configurationRevision: 1,
        configurationSha256: canonicalDigest(ctx.configRev1),
      },
      registrationAuthority: {
        registrar: registrarAccount.address.toLowerCase() as Address,
        registrarRevision: "1",
        maxSafeBlockAgeSeconds: "600",
      },
    };
    const planFile = join(bindDir, "web2-original.json");
    await writeFile(
      planFile,
      canonical(signRecord(installFirstPlan, trust, pkcs8)) + "\n",
      { mode: 0o600 },
    );

    if (live) {
      const policy = verifyRecord(signedPolicy, trust);
      const release = await verifyWeb2BootstrapRelease(bootstrap.signed, trust);
      const installed = verifyRecord(await readPrivateJSON<SignedRecord<Web2InstallPlan>>(planFile), trust);
      assert.equal(installed.generation, 1);
      assert.equal(installed.releaseArtifactDigest, release.artifactDigest);
      assert.equal(policy.bootstrapArtifactDigest, release.artifactDigest);
      assert.equal(policy.graph.migrationPlanFile, join(release.root, "migration-plan.json"));
      await validateWeb2PolicyFeatures(policy, release);
      await checkFreshLiveQuicknetLedger(release, paid, drawing);
    }

    const makeWizardJournal = (
      plan: Web2InstallPlan,
      overrideEnrollment = ctx.draftRegistered.enrollment,
    ) => ({
      schema: "pirate.web2-wizard-original/1",
      policyHash: policyHash(ctx.hostedPolicy),
      revision: 12,
      phase: "running",
      pending: null,
      request: {
        name: ctx.draftRegistered.name,
        origin,
        controller: ctx.configRev1.controller,
        publisher: ctx.configRev1.publisher,
      },
      plan: planDocument(ctx.regPlan),
      deployment: ctx.deployment,
      prepared: ctx.preparedEnrollment,
      controllerSignature: ctx.controllerSignature,
      recipientProofs: null,
      enrollment: overrideEnrollment,
      rejectedAuthorizations: [],
      installDraft: plan.draft,
      installPlan: {
        planId: plan.planId,
        planDigest: canonicalDigest(plan),
        installationId: hostInstallationId,
        binding: {
          generation: plan.generation,
          planId: plan.planId,
          durableScope,
          releaseArtifactDigest: bootstrap.body.artifactDigest as Hex,
          releaseSourceDigest: bootstrap.body.sourceDigest as Hex,
          targetDigest,
          hostFingerprint,
        },
        summary: {
          name: plan.draft.name,
          origin,
          communityId: ctx.communityId,
          controller: ctx.configRev1.controller,
          publisher: ctx.configRev1.publisher,
          registrationTransaction:
            plan.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1"
              ? plan.enrollment.transactionHash
              : null,
          verifiedListing: false,
          namesEnabled: false,
          learningEnabled: false,
          danceEnabled: false,
        },
      },
      installationCommitment: null,
      observation: {
        planId: plan.planId,
        planDigest: canonicalDigest(plan),
        installationId: hostInstallationId,
        state: "running",
      },
      installationReselection: null,
    });
    const wizardJournalPath = join(wizardDir, "web2-wizard-original.json");
    await writeFile(
      wizardJournalPath,
      JSON.stringify(makeWizardJournal(installFirstPlan)),
      { mode: 0o600 },
    );

    // Start real managed key agent with private-practice-activation admission.
    const selfIdentity = await processIdentity(process.pid);
    assert(selfIdentity);
    const agentLease = await acquireOperation(
      leaseDir,
      "a4-agent-lease",
      hostInstallationId,
      { kind: "test-agent" },
      selfIdentity.pidNamespace,
    );
    t.after(() => agentLease.release().catch(() => {}));
    const signingKeyFile = join(agentDir, "issuer.pkcs8");
    const pubKeyFile = join(agentDir, "publisher.key");
    const mediaKeyFile = join(agentDir, "media.key");
    const speechKeyFile = join(agentDir, "speech.key");
    await writeFile(signingKeyFile, pkcs8, { mode: 0o600 });
    await writeFile(pubKeyFile, Buffer.from(publisherKey.slice(2), "hex"), {
      mode: 0o600,
    });
    await writeFile(mediaKeyFile, randomBytes(32), { mode: 0o600 });
    await writeFile(speechKeyFile, randomBytes(32), { mode: 0o600 });
    const authKey = randomBytes(32);
    const authKeyFile = join(work, "auth.key");
    await writeFile(authKeyFile, authKey, { mode: 0o600 });
    const agentSock = join(agentDir, "agent.sock");
    const keyAgent = await startManagedKeyAgent({
      socket: agentSock,
      directory: agentDir,
      installationId: hostInstallationId,
      authenticationKey: authKey,
      lease: agentLease,
      keys: [
        { ref: "community-publisher", generation: 1, path: pubKeyFile, bytes: 32 },
        { ref: "community-media", generation: 1, path: mediaKeyFile, bytes: 32 },
        { ref: "community-speech", generation: 1, path: speechKeyFile, bytes: 32 },
      ],
      signingKeyFile,
      trust,
      permittedProfileDigests: new Set(),
      web2Signing: {
        directory: handoffDir,
        admissions: [
          {
            purpose: "private-practice-activation",
            generation: 1,
            installPlanFile: planFile,
            bindingPolicyFile: policyFile,
          },
        ],
      },
      capturedRoots: [],
    });
    t.after(() => keyAgent.close());

    // Open real production bootstrap inputs.
    const prodConfigPath = join(work, "prod-backend.json");
    await writeFile(
      prodConfigPath,
      JSON.stringify({
        schema: "pirate.production-web2-bootstrap/1",
        installationId: hostInstallationId,
        controlDirectory: controlDir,
        bootstrap: bootstrap.signed,
        trust,
        keyAuthenticationFile: authKeyFile,
        keyAgent: { socket: agentSock, web2SigningDirectory: handoffDir },
        managedInputsFile: join(work, "unused-managed-inputs.json"),
        managedInputsTrust: trust,
        rpcTransportUrl: anvil.rpcUrl,
        signingOrigin: "https://signing.example",
        wizardDirectory: wizardDir,
        bindingPolicy: signedPolicy,
        media: { keyRef: "community-media", keyGeneration: 1 },
        speech: { keyRef: "community-speech", keyGeneration: 1 },
        dns: { serverIpv4: "203.0.113.10" },
        canonicalIngress: { port: 443, caFile: join(work, "unused-ca.pem") },
        wizard: {
          notice: ctx.notice,
          deployment: {
            postingPeriod: ctx.deployment.postingPeriod,
            rpcUrl: ctx.deployment.rpcUrl,
            ipfsGateways: ctx.deployment.ipfsGateways,
            managedOrigin: ctx.deployment.managedOrigin,
            posts: ctx.deployment.posts,
            freshness: ctx.deployment.freshness,
          },
          configuration: {
            operatorPayments: ctx.configRev1.operatorPayments,
            signingKeyId: ctx.configRev1.feed.signingKeyId,
            policies: ctx.configRev1.policies,
          },
          policy: policyDocument(ctx.hostedPolicy),
        },
      }),
      { mode: 0o600 },
    );

    if (!quicknet) anvil.freezeSafe(true);
    const prod = await createProductionWeb2BootstrapInputs(prodConfigPath, {
      contentTransport: ipfs.send,
    });
    try {

    assert.equal(prod.binding.chain.initialSetup, !quicknet);
    // A generic activation reader has no initial setup authority. A later
    // generation must never present an action the settled host would reject.
    if (!quicknet) {
      let pins = 0;
      const later = await createWeb2ActivationSetup(wizardDir, {
        activation: { template, chain: ctx.chain, activate: async () => "unused" },
        pinConfiguration: async () => { pins++; },
        now: () => Math.floor(Date.now() / 1000),
      });
      await assert.rejects(later.act("activation-prepare", {}, ctx.draftRegistered));
      assert.equal(pins, 0);
      assert.equal(later.snapshot()?.prepared, false);
    }
    // Prepare real Approval 4 batch and execute both calls on Anvil.
    const actPrep = await createWeb2ActivationSetup(wizardDir, {
      activation: {
        firstActivation: async () => !quicknet,
        template,
        chain: ctx.chain,
        activate: async () => "unused",
      },
      pinConfiguration: async (pin) => {
        ipfs.put(pin.uri, pin.bytes);
      },
      now: () => Math.floor(Date.now() / 1000),
    });
    await actPrep.act("activation-prepare", {}, ctx.draftRegistered);
    const preparedAct = actPrep.snapshot()!;
    assert(preparedAct.prepared && preparedAct.batch && preparedAct.requestDigest);
    // A cached height can still be the one before the registration's block.
    const beforeActivation = await ctx.client.getBlockNumber({ cacheTime: 0 });
    assert(beforeActivation >= ctx.regReceipt.blockNumber);
    const fork = await anvil.rpc("evm_snapshot", []);

    const publishTxHash = await ctx.controllerWallet.sendTransaction({
      to: preparedAct.batch.calls[0].address,
      data: preparedAct.batch.calls[0].data,
      value: 0n,
    });
    assert.equal(
      (await ctx.client.waitForTransactionReceipt({ hash: publishTxHash }))
        .status,
      "success",
    );
    const danceTxHash = await ctx.controllerWallet.sendTransaction({
      to: preparedAct.batch.calls[1].address,
      data: preparedAct.batch.calls[1].data,
      value: 0n,
    });
    assert.equal(
      (await ctx.client.waitForTransactionReceipt({ hash: danceTxHash })).status,
      "success",
    );
    await anvil.mineSync(3);

    // Persist a valid live publishing sidecar so prod.createWizard's activation-* guard passes.
    const nowSec = Math.floor(Date.now() / 1000);
    const grantWindowBase = {
      schema: "pirate.owner-publishing-grant/1" as const,
      communityId: ctx.communityId,
      communityOrigin: origin,
      ownerWallet: ctx.configRev1.controller,
      policy: ctx.configRev1.policies.admission,
      destination: {
        chainId: CHAIN_ID,
        postsContract: ctx.posts,
        publisher: ctx.configRev1.publisher,
      },
      validFrom: nowSec - 60,
      expiresAt: nowSec + 3600,
      limits: {
        songs: 10,
        pinAdds: 50,
        pinBytes: "100000000",
        recognitionRequests: 50,
        postFeeWei: "100000000000000000",
      },
    };
    const grantWindow: OwnerBudgetGrant = validateOwnerGrant({
      ...grantWindowBase,
      sha256: hashJson(grantWindowBase),
    });
    const fakeScope = {
      schema: "pirate.web2-owner-grant-scope/1" as const,
      enrollmentId: ctx.enrollmentId,
      installationId: ctx.installationId,
      hostInstallationId,
      deploymentDigest: hashJson(ctx.deployment),
      communityId: ctx.communityId,
      origin,
      controller: ctx.configRev1.controller,
      ownerWallet: ctx.configRev1.controller,
      policy: ctx.configRev1.policies.admission,
      chainId: CHAIN_ID,
      postsContract: ctx.posts,
      publisher: ctx.configRev1.publisher,
    };
    const fakeAdmissionRef = hashText("a4-test-admission-ref");
    const fakeSelectionCore = {
      schema: "pirate.web2-configured-owner-grant/1" as const,
      scope: fakeScope,
      grant: grantWindow,
      admissionReference: fakeAdmissionRef,
    };
    const fakeSelection = {
      ...fakeSelectionCore,
      selectionDigest: hashJson(fakeSelectionCore),
    };
    const fakeAuth = {
      schema: "pirate.owner-publishing-authorization/2" as const,
      communityId: ctx.communityId,
      ownerWallet: ctx.configRev1.controller,
      policy: ctx.configRev1.policies.admission,
      validFrom: grantWindow.validFrom,
      expiresAt: grantWindow.expiresAt,
    };
    const fakeAccepted = {
      schema: "pirate.owner-publishing-authorization-record/2" as const,
      authorization: fakeAuth,
      signature: ("0x" + "11".repeat(65)) as Hex,
    };
    const fakeCustodyDigest = hashText("custody");
    const fakeAttachmentCore = {
      schema: "pirate.web2-publishing-attachment/1" as const,
      selection: fakeSelection,
      authorization: fakeAccepted,
      custodyBindingDigest: fakeCustodyDigest,
    };
    const fakeAttachment = {
      ...fakeAttachmentCore,
      digest: hashJson(fakeAttachmentCore),
    };
    const signingJournal = await createWeb2SigningJournal(wizardDir);
    await signingJournal.save({
      schema: "pirate.web2-signing-sidecar/1",
      selection: fakeSelection,
      custodyBindingDigest: fakeCustodyDigest,
      authorization: fakeAuth,
      accepted: fakeAccepted,
      attachmentPending: false,
      attachment: fakeAttachment,
    });

    let runtimeActivateCalls = 0;
    const openWizardHttp = async (plan: Web2InstallPlan) => {
      const port = await pickFreePort();
      const rt = await prod.createWizard({
        ...{ settlementReadMs: 40 },
        directory: wizardDir,
        dist: distDir,
        authorization: { authorize: async () => {} },
        installation: {
          prepare: async () => {
            throw new Error("unused");
          },
          apply: async () => {
            throw new Error("unused");
          },
          status: async () => ({
            planId,
            planDigest: canonicalDigest(plan),
            installationId: hostInstallationId,
            state: "running",
          }),
          checkPrivatePracticeActivation: async () => {},
          activatePrivatePractice: async () => {
            runtimeActivateCalls++;
            // The actual restart, TLS challenge and publishing gate run in
            // web2-publishing-activation-restart.test.ts against the Linux app.
            return {
              planId,
              planDigest: canonicalDigest(plan),
              installationId: hostInstallationId,
              state: "running",
              restartElapsedMs: 123,
            };
          },
          close: async () => {},
        },
        mediaStorage: {
          status: async () => ({
            generation: 1,
            savedAt: nowSec,
            provider: "filebase",
            check: { checkedAt: nowSec },
            observation: { outcome: "ok", checkedAt: nowSec },
            definitiveObservation: { outcome: "ok", checkedAt: nowSec },
          }),
        } as never,
        speechCredential: {
          status: async () => ({
            generation: 1,
            savedAt: nowSec,
            check: { checkedAt: nowSec },
            observation: { outcome: "ok", checkedAt: nowSec },
            definitiveObservation: { outcome: "ok", checkedAt: nowSec },
          }),
        } as never,
      });
      await rt.listen(port);
      const wizardOrigin = `http://127.0.0.1:${port}`;
      const post = async (
        action: string,
        body: Record<string, unknown> = {},
      ) => {
        const s = (await (
          await fetch(`${wizardOrigin}/api/web2/state`)
        ).json()) as {
          csrf: string;
          view: { revision: number };
        };
        const r = await fetch(`${wizardOrigin}/api/web2/${action}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: wizardOrigin,
            "x-wizard-token": s.csrf,
          },
          body: JSON.stringify({ ...body, revision: s.view.revision }),
        });
        return {
          status: r.status,
          json: (await r.json()) as Record<string, unknown>,
        };
      };
      return { rt, post };
    };

    const activationPath = join(wizardDir, "web2-activation-sidecar.json");
    const pendingBytes = await readFile(activationPath, "utf8");
    // --- 1A. Install-first plan (plan.draft.enrollment.operations === []): MUST SUCCEED ---
    if (emptySlot) {
      // The signed template permits an empty dormant slot at revision one.
      await writeFile(join(admissionDir, "web2-private-practice-activation.json"), "",
        { mode: 0o600, flag: "wx" });
      assert.equal((await ctx.client.getBlock({ blockTag: "safe" })).number, 0n);
    }
    // The registration is safe and only the activation is not.
    if (quicknet) anvil.freezeSafe(beforeActivation);
    const w1 = await openWizardHttp(installFirstPlan);
    try {
      if (quicknet) {
        // Without the transaction, a settled host does not use the current block.
        const unnamed = await w1.post("activation-reconcile");
        assert.equal(unnamed.status, 503);
        assert.equal(unnamed.json.code, "web2_activation_safe_block_pending");
        assert.equal(await readFile(activationPath, "utf8"), pendingBytes);
        assert.equal(runtimeActivateCalls, 0);
      }
      const confirm = () => w1.post("activation-confirm", {
        transactionHash: publishTxHash.toLowerCase(),
        requestDigest: preparedAct.requestDigest,
      });
      anvil.unindexed.from = beforeActivation + 1n;
      if (emptySlot) {
        // Events that stay away leave the activation unconfirmed, not failed.
        anvil.unindexed.answers = Infinity;
        const waiting = await confirm();
        assert.equal(waiting.status, 200, JSON.stringify(waiting.json));
        assert.equal(runtimeActivateCalls, 0);
        assert.equal((JSON.parse(await readFile(activationPath, "utf8")) as { live: boolean }).live, false);
        await assert.rejects(readFile(join(admissionDir, "web2-private-practice-activation.json"))
          .then((bytes) => assert(bytes.length > 0)));
      }
      // Events that arrive a moment later do not cost the owner a second request.
      anvil.unindexed.answers = 2;
      const confirmRes = await confirm();
      assert.equal(anvil.unindexed.answers, 0);
      assert.equal(
        confirmRes.status,
        200,
        `install-first activation-confirm must succeed, got ${confirmRes.status}: ${JSON.stringify(confirmRes.json)}`,
      );
      assert.equal(runtimeActivateCalls, 1);
      assert.equal((await ctx.client.getBlock({ blockTag: "safe" })).number, quicknet ? beforeActivation : 0n);
      if (quicknet) anvil.freezeSafe(false);

      const ppActFile = join(
        admissionDir,
        "web2-private-practice-activation.json",
      );
      const signedPpAct = await readPrivateJSON<SignedRecord<unknown>>(ppActFile);
      const verifiedPpAct = web2PrivatePracticeActivationBody(
        verifyRecord(signedPpAct, trust),
        installFirstPlan,
        template,
      );
      assert.equal(verifiedPpAct.configurationRevision, 2);
      assert.equal(
        verifiedPpAct.activationTransactionHash,
        publishTxHash.toLowerCase(),
      );
      assert.equal(verifiedPpAct.learningRecords, ctx.learningResults);
      if (quicknet) {
        const policy = verifyRecord(await readPrivateJSON<SignedRecord<Web2RuntimeBindingPolicy>>(policyFile), trust);
        const release = await verifyWeb2BootstrapRelease(
          await readPrivateJSON<SignedRecord<Web2BootstrapRelease>>(bootstrap.file), trust,
        );
        await validateWeb2PolicyFeatures(policy, release);
        assert.equal(policy.generation, 1);
        assert.equal(verifiedPpAct.generation, 1);
        assert.equal(policy.bootstrapArtifactDigest, release.artifactDigest);
        assert.equal(installFirstPlan.releaseArtifactDigest, release.artifactDigest);
        assert.equal(policy.privatePractice, undefined);
        if (live) {
          assert(policy.live?.enabled);
          assert.deepEqual(policy.live, liveSelection);
          assert.equal((policy.graph.maintenanceConfiguration as { intervalSeconds: number }).intervalSeconds, 60);
          assert.equal(policy.target.livePolicyDigest, undefined);
          assert.equal(policy.target.maintenanceTransition, undefined);
          assert.equal(policy.liveClient, undefined);
          const direct = structuredClone(policy);
          direct.graph.applicationBindings.push({ name: "LIVE_HOST_WALLET", text: policy.live.hostWallet });
          await assert.rejects(validateWeb2PolicyFeatures(direct, release), /web2_live_direct_graph_binding_refused/);
        } else {
          assert.equal(policy.live, undefined);
        }
        assert.equal(policy.graph.fixtureTransport, undefined);
        assert(!policy.graph.applicationBindings.some(b => b.name === "REWARDS_PROFILE_JSON"));
        const selected = policy.privatePracticeTemplate;
        assert(selected?.rewards);
        assert.equal(verifiedPpAct.privatePracticeDigest, hashJson(selected));
        const profile = selected.rewards.profile;
        assert.equal(profile.mode, "quicknet-6343");
        assert.equal(profile.chainId, 6343);
        assert.equal(profile.ticketWallet, "");
        assert.equal(profile.resultSourceHash, template.rewards?.profile.resultSourceHash);
        const injected = structuredClone(policy);
        injected.graph.applicationBindings.push({ name: "QUICKNET_KARAOKE_SOURCE", text: profile.resultSourceHash });
        await assert.rejects(validateWeb2PolicyFeatures(injected, release), /authority_conflict/);
        // A different ticket issuer cannot claim the enrolled publisher's authority.
        const otherIssuer = structuredClone(policy);
        assert(otherIssuer.publisherCustody && otherIssuer.privatePracticeTemplate?.learning);
        otherIssuer.privatePracticeTemplate.learning.karaokeOperator.issuerAddress =
          otherIssuer.privatePracticeTemplate.learning.contract;
        await assert.rejects(validateWeb2PolicyFeatures(otherIssuer, release), /authority_conflict/);
        const redirected = structuredClone(selected);
        redirected.rewards!.profile.resultSourceHash = hashText("different-source");
        assert.throws(() => web2PrivatePracticeActivationBody(verifiedPpAct, installFirstPlan, redirected),
          /web2_private_practice_activation_changed/);
        const changed = structuredClone(selected);
        changed.rewards!.profile.programId = hashText("different-program");
        assert.throws(() => web2PrivatePracticeActivationBody(verifiedPpAct, installFirstPlan, changed),
          /web2_private_practice_activation_changed/);

        const bytes = await readFile(policy.graph.migrationPlanFile);
        assert.equal(sha256Hex(bytes), release.files["migration-plan.json"]);
        const rows = JSON.parse(bytes.toString("utf8")).migrations as { name: string; sha256: string }[];
        const sql = "0030_quicknet.sql";
        const pin = quicknetPin;
        assert.deepEqual(rows.filter(row => row.name === sql).map(row => row.sha256), [pin]);
        assert.equal(release.files["sql/" + sql], pin);
        assert.equal(sha256Hex(await readFile(join(release.root, "sql", sql))), pin);

        // Recreate the launcher's graph from the verified activation. Never start it here.
        const deployment = installFirstPlan.draft.deployment;
        const produced = buildWeb2PrivatePracticeFromPolicy(
          deployment, policy.graph.durableScope, verifiedPpAct.privatePractice,
        );
        assert.equal(produced.profile.activities.rewards?.profileHash, hashJson(profile));

        // Even matching issuer signatures cannot supply an absent or unplanned schema.
        for (const omit of [undefined, "0030_quicknet.sql", "0029_live.sql", "0031_live_paid_orders.sql", "0032_drawing_sender.sql"] as const) {
          if (!drawing && omit === "0032_drawing_sender.sql") continue;
          if (!paid && omit === "0031_live_paid_orders.sql") continue;
          if (!live && omit === "0029_live.sql") continue;
          const alternate = await createMinimalBootstrap(
            await mkdtemp(join(work, "other-release-")), trust, pkcs8,
            omit ? { ...produced.migrations, liveSwarm: live, livePaid: paid } : undefined, omit,
          );
          const other = await verifyWeb2BootstrapRelease(alternate.signed, trust);
          const revised = structuredClone(policy);
          revised.bootstrapArtifactDigest = other.artifactDigest;
          revised.bootstrapSourceDigest = other.sourceDigest;
          revised.graph.releaseRoot = other.root;
          revised.graph.migrationPlanFile = join(other.root, "migration-plan.json");
          revised.graph.schemaPath = join(other.root, "workerd.capnp");
          await assert.rejects(validateWeb2PolicyFeatures(
            verifyRecord(signRecord(revised, trust, pkcs8), trust), other,
          ), omit === "0032_drawing_sender.sql" ? /web2_drawing_migration_required/
            : paid && (omit === "0029_live.sql" || omit === "0031_live_paid_orders.sql")
            ? /web2_live_paid_ledger_required/
            : omit === "0029_live.sql" ? /web2_live_migration_missing/ : /web2_quicknet_migration_required/);
        }
        const firstSong = applyWeb2PolicyFeatures({
          ...policy.graph, directoryRuntimeBinding: JSON.stringify(deployment),
        }, policy, installFirstPlan.draft);
        requireLiveGraph(policy, firstSong);
        assert(!firstSong.applicationBindings.some(b => b.name === "REWARDS_PROFILE_JSON"));
        const { graph } = applyWeb2PrivatePracticeToGraph(firstSong, produced);
        requireLiveGraph(policy, graph);
        if (liveSelection) {
          if ("nodeAuthTokenFile" in liveSelection) {
            await writeFile(liveSelection.nodeAuthTokenFile, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
          }
          await writeFile(liveSelection.feedKeyFile, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
          await verifyWeb2LiveSecretCustody(graph);
          await chmod(liveSelection.feedKeyFile, 0o644);
          await assert.rejects(verifyWeb2LiveSecretCustody(graph));
          await chmod(liveSelection.feedKeyFile, 0o600);
        } else {
          assert(!graph.applicationBindings.some(b => b.name.startsWith("LIVE_")));
          assert(!graph.secretBindings.some(b => b.name.startsWith("LIVE_")));
        }
        assert.equal(graph.fixtureTransport, undefined);
        if (live) {
          assert.equal((graph.maintenanceConfiguration as { intervalSeconds: number }).intervalSeconds, 60);
          assert.equal(graph.applicationBindings.find(b => b.name === "LIVE_HOST_WALLET")?.text,
            ctx.configRev1.controller.toLowerCase());
        }
        if (paid) {
          assert(liveSelection && "paidOwner" in liveSelection);
          const selected = Object.fromEntries(graph.applicationBindings.map(b => [b.name, b.text]));
          assert.equal(selected.LIVE_PAID_OWNER, liveSelection.paidOwner);
          assert.deepEqual([selected.LIVE_PAID_RPC_A, selected.LIVE_PAID_RPC_B], liveSelection.gnosisRpcUrls);
          assert(!Object.hasOwn(selected, "LIVE_SWARM_POSTAGE_BATCH_ID"));
          assert(!Object.hasOwn(selected, "LIVE_SWARM_NODE_AUTH_TOKEN"));
          assert.equal(graph.secretBindings.filter(b => b.name === "LIVE_SWARM_NODE_AUTH_TOKEN").length, 1);
        }
        const drawingKeys = graph.secretBindings.filter(b => b.name === "DRAWING_SIGNER_PRIVATE_KEY");
        assert.equal(drawingKeys.length, Number(drawing));
        if (drawing) {
          assert.notEqual(profile.drawingWallet, profile.payoutWallet);
          await assert.rejects(verifyWeb2DrawingKeyCustody(graph), /^Error: web2_drawing_key_private_file_required$/);
          await writeFile(drawingKeys[0].path, drawingTestKey, { flag: "wx", mode: 0o600 });
        }
        await verifyWeb2DrawingKeyCustody(graph);
        const raw = graph.applicationBindings.find(b => b.name === "REWARDS_PROFILE_JSON")?.text;
        assert(raw);
        assert.deepEqual(web2RewardProfile(raw), profile);
        const sourceName = "QUICKNET_KARAOKE_SOURCE";
        assert.equal(graph.applicationBindings.find(b => b.name === sourceName)?.text, profile.resultSourceHash);
        const service = graph.applicationBindings.find(b => b.name === "KARAOKE_OPERATOR")?.service;
        const actor = graph.actors.find(a => a.service === service);
        assert(actor);
        assert.equal(actor.bindings.find(b => b.name === sourceName)?.text, profile.resultSourceHash);
        assert(!actor.bindings.some(b => b.name === "RESULTS_V4_CONTRACT"));
        assert(!graph.applicationBindings.some(b => /^WEB2_REWARDS_(MEGAPOT|SIMULATED|STUDY)/.test(b.name)));
        console.log(JSON.stringify({
          event: live ? "fresh-quicknet-live-approval-4" : "fresh-quicknet-approval-4",
          ...(live && { liveMigrationSha256: livePin }),
          ...(paid && { paidOrderMigrationSha256: paidPin }),
          generation: verifiedPpAct.generation,
          profileHash: hashJson(profile), migrationSha256: pin, providerStarted: false,
        }));
      }

      // Idempotent activation-reconcile returns 200 with unchanged activation file.
      const beforeBytes = await readFile(ppActFile, "utf8");
      const reconcileRes = await w1.post("activation-reconcile", {});
      assert.equal(reconcileRes.status, 200);
      assert.equal(await readFile(ppActFile, "utf8"), beforeBytes);
    } finally {
      await w1.rt.close();
    }

    if (emptySlot) {
      const accepted = await readFile(activationPath, "utf8");
      const record = join(admissionDir, "web2-private-practice-activation.json");
      const signed = await readFile(record, "utf8");
      const sidecar = async () => JSON.parse(await readFile(activationPath, "utf8")) as {
        live: boolean; activationPending: boolean; confirmedOnChain: boolean; transactionHash: Hex };
      const until = async (ready: () => Promise<boolean>) => {
        for (const end = Date.now() + 10_000; Date.now() < end; await new Promise(r => setTimeout(r, 25)))
          if (await ready()) return true;
        return false;
      };
      const danceRaw = await anvil.rpc("eth_getRawTransactionByHash", [danceTxHash]);
      const publishRaw = await anvil.rpc("eth_getRawTransactionByHash", [publishTxHash]) as Hex;
      const included = async () => (await anvil.rpc("eth_getTransactionReceipt", [publishTxHash])) !== null;
      let w = await openWizardHttp(installFirstPlan);
      try {
        // The network replaces the activation's block and loses the transaction.
        anvil.offline.on = true;
        assert.equal(await anvil.rpc("evm_revert", [fork]), true);
        const lost = await anvil.rpc("evm_snapshot", []);
        await anvil.mineSync(4);
        assert(await until(async () => !(await sidecar()).live));
        assert.deepEqual(await sidecar(), { ...JSON.parse(accepted),
          live: false, activationPending: true, confirmedOnChain: false });
        assert.equal(await readFile(record, "utf8"), signed);
        assert.equal(runtimeActivateCalls, 1);
        // Without any request, the Wizard offers the owner's same signed bytes
        // a limited number of times.
        assert(await until(async () => anvil.offline.offered.length === 6));
        await new Promise(r => setTimeout(r, 3_000));
        assert.deepEqual(anvil.offline.offered, Array(6).fill(publishRaw));
        assert.equal((await sidecar()).live, false);
        // A restart offers them again, and stops once the network has them.
        await w.rt.close();
        anvil.offline.on = false;
        w = await openWizardHttp(installFirstPlan);
        assert(await until(included));
        assert.equal(runtimeActivateCalls, 1);
        // If it is lost once more, the next status read also offers it.
        await new Promise(r => setTimeout(r, 400));
        assert.equal(await anvil.rpc("evm_revert", [lost]), true);
        await anvil.mineSync(4);
        await new Promise(r => setTimeout(r, 400));
        assert.equal(await included(), false);
        assert.equal((await w.post("activation-reconcile")).status, 200);
        assert(await until(included));
        assert.equal(anvil.offline.offered.length, 6);
        assert.equal(await anvil.rpc("eth_sendRawTransaction", [danceRaw]), danceTxHash);
        await anvil.mineSync(2);
        assert.equal((await w.post("activation-reconcile")).status, 200);
        assert.equal(await readFile(activationPath, "utf8"), accepted);
        assert.equal(await readFile(record, "utf8"), signed);
        assert.equal(runtimeActivateCalls, 2);
        // Once safe holds the revision, a forgotten receipt cannot undo it.
        anvil.freezeSafe(false);
        anvil.forgotten.hash = publishTxHash;
        const restarted = await openWizardHttp(installFirstPlan);
        try {
          assert(await until(async () => anvil.forgotten.reads > 0));
          await new Promise(r => setTimeout(r, 400));
          assert.equal(await readFile(activationPath, "utf8"), accepted);
        } finally {
          await restarted.rt.close();
        }
      } finally {
        await w.rt.close();
        anvil.forgotten.hash = undefined;
        anvil.freezeSafe(true);
        runtimeActivateCalls = 1;
      }
    }
    if (!quicknet) {
      const liveBytes = await readFile(activationPath, "utf8");
      const live = await openWizardHttp(installFirstPlan);
      try {
        assert.equal((await live.post("activation-prepare", {})).status, 200);
        assert.equal((await live.post("activation-reconcile", {})).status, 200);
        assert.equal(await readFile(activationPath, "utf8"), liveBytes);
        assert.equal(runtimeActivateCalls, 1);
      } finally {
        await live.rt.close();
      }
      // The signed host record survived but the Wizard lost the transaction.
      await writeFile(activationPath, pendingBytes);
      const lost = await openWizardHttp(installFirstPlan);
      try {
        const pending = await lost.post("activation-reconcile", {});
        assert.equal(pending.status, 503);
        assert.equal(pending.json.code, "web2_activation_safe_block_pending");
        assert.equal(await readFile(activationPath, "utf8"), pendingBytes);
        assert.equal(runtimeActivateCalls, 1);
      } finally {
        await lost.rt.close();
      }
      await assert.rejects(requireWeb2ActivationCommunity({
        policy: ctx.hostedPolicy, communityId: ctx.communityId,
        activation: { template, chain: ctx.chain, firstActivation: async () => false },
      }), { code: "web2_activation_safe_block_pending", status: 503 });
      anvil.freezeSafe(false);
      await writeFile(activationPath, liveBytes);
      const settled = await openWizardHttp(installFirstPlan);
      try {
        assert.equal((await settled.post("activation-reconcile", {})).status, 200);
        assert.equal(runtimeActivateCalls, 1);
      } finally {
        await settled.rt.close();
      }
    }

    // --- 1C. Tamper & coded HTTP responses through createWizardServer (NOT 502) ---
    const ppActFile = join(admissionDir, "web2-private-practice-activation.json");
    const savedSidecar = JSON.parse(
      await readFile(join(wizardDir, "web2-activation-sidecar.json"), "utf8"),
    );
    await writeFile(
      join(wizardDir, "web2-activation-sidecar.json"),
      canonical({ ...savedSidecar, live: false, activationPending: true }) + "\n",
      { mode: 0o600 },
    );
    await rm(ppActFile);

    // Tamper registration tx hash in journal -> 503 original_install_transaction_unavailable
    // when journal & draft both carry nonexistent tx hash, then 409 web2_post_receipt_draft_changed
    // when disk journal differs from the in-memory draft!
    await writeFile(
      wizardJournalPath,
      JSON.stringify(
        makeWizardJournal(installFirstPlan, {
          ...ctx.draftRegistered.enrollment,
          operations: [
            {
              kind: "registration",
              state: "consumed",
              transactionHash: ("0x" + "9".repeat(64)) as Hex,
              receipt: {
                transactionHash: ("0x" + "9".repeat(64)) as Hex,
                blockNumber: String(ctx.regReceipt.blockNumber),
                blockHash: ctx.regReceipt.blockHash.toLowerCase() as Hex,
              },
            },
          ],
        }),
      ),
      { mode: 0o600 },
    );
    const wTamper = await openWizardHttp(installFirstPlan);
    try {
      const missingTxRes = await wTamper.post("activation-reconcile", {});
      assert.equal(missingTxRes.status, 503);
      assert.equal(
        missingTxRes.json.code,
        "original_install_transaction_unavailable",
      );

      // Now restore valid tx hash on disk while wTamper holds tampered enrollment in memory ->
      // assertSameRegistration must return coded 409 web2_post_receipt_draft_changed!
      await writeFile(
        wizardJournalPath,
        JSON.stringify(makeWizardJournal(installFirstPlan)),
        { mode: 0o600 },
      );
      const mismatchRes = await wTamper.post("activation-reconcile", {});
      assert.equal(mismatchRes.status, 409);
      assert.equal(mismatchRes.json.code, "web2_post_receipt_draft_changed");
    } finally {
      await wTamper.rt.close();
    }

    // Corrupt existing web2-private-practice-activation.json -> coded 409 web2_private_practice_activation_changed!
    await writeFile(ppActFile, "{corrupt-json", { mode: 0o600 });
    const wCorrupt = await openWizardHttp(installFirstPlan);
    try {
      const corruptRes = await wCorrupt.post("activation-reconcile", {});
      assert.equal(corruptRes.status, 409);
      assert.equal(
        corruptRes.json.code,
        "web2_private_practice_activation_changed",
      );
    } finally {
      await wCorrupt.rt.close();
    }

    // --- 1B. Register-first plan (plan.draft already has consumed registration) MUST ALSO SUCCEED ---
    await rm(ppActFile);
    const registerFirstPlan: Web2InstallPlan = {
      ...installFirstPlan,
      draft: ctx.draftRegistered,
      enrollment: {
        schema: "pirate.linux-web2-enrollment-evidence/1",
        transactionHash: ctx.regTxHash,
        registrationBlock: String(ctx.regReceipt.blockNumber),
        registrationBlockHash: ctx.regReceipt.blockHash.toLowerCase() as Hex,
        safeBlock: String(ctx.regReceipt.blockNumber),
        safeBlockHash: ctx.regReceipt.blockHash.toLowerCase() as Hex,
        observedAt: String(Math.floor(Date.now() / 1000)),
        configurationRevision: 1,
        configurationSha256: canonicalDigest(ctx.configRev1),
      },
    };
    await writeFile(
      planFile,
      canonical(signRecord(registerFirstPlan, trust, pkcs8)) + "\n",
      { mode: 0o600 },
    );
    await writeFile(
      wizardJournalPath,
      JSON.stringify(makeWizardJournal(registerFirstPlan)),
      { mode: 0o600 },
    );
    const wRegFirst = await openWizardHttp(registerFirstPlan);
    try {
      const regFirstRes = await wRegFirst.post("activation-reconcile", {});
      assert.equal(
        regFirstRes.status,
        200,
        `register-first activation-reconcile must succeed: ${JSON.stringify(regFirstRes.json)}`,
      );
      const verifiedRegFirst = web2PrivatePracticeActivationBody(
        verifyRecord(
          await readPrivateJSON<SignedRecord<unknown>>(ppActFile),
          trust,
        ),
        registerFirstPlan,
        template,
      );
      assert.equal(verifiedRegFirst.configurationRevision, 2);
    } finally {
      await wRegFirst.rt.close();
    }

    // --- 1C. The plan recorded the registration before safe, and the network
    // then included the same transaction in another block. ---
    const { transactionHash: _hash, registrationBlock: _block, registrationBlockHash: _blockHash,
      safeBlock: _safe, safeBlockHash: _safeHash, ...evidence } = registerFirstPlan.enrollment as Web2EnrollmentEvidence & {
        safeBlock: string; safeBlockHash: Hex };
    const activateRecorded = async (blockNumber: bigint, blockHash: Hex, provisional: boolean) => {
      const enrollment = { ...ctx.draftRegistered.enrollment, operations: ctx.draftRegistered.enrollment.operations.map(op =>
        ({ ...op, receipt: { transactionHash: ctx.regTxHash, blockNumber: String(blockNumber), blockHash } })) };
      const plan: Web2InstallPlan = { ...registerFirstPlan, draft: { ...ctx.draftRegistered, enrollment },
        enrollment: { ...evidence, transactionHash: ctx.regTxHash,
          registrationBlock: String(blockNumber), registrationBlockHash: blockHash,
          ...(provisional ? { includedBlock: String(blockNumber), includedBlockHash: blockHash }
            : { safeBlock: String(blockNumber), safeBlockHash: blockHash }) } as Web2EnrollmentEvidence };
      await rm(ppActFile, { force: true });
      await writeFile(planFile, canonical(signRecord(plan, trust, pkcs8)) + "\n", { mode: 0o600 });
      await writeFile(wizardJournalPath, JSON.stringify(makeWizardJournal(plan, enrollment)), { mode: 0o600 });
      await writeFile(join(wizardDir, "web2-activation-sidecar.json"), canonical({ ...savedSidecar, live: false,
        confirmedOnChain: false, activationPending: true }) + "\n", { mode: 0o600 });
      const w = await openWizardHttp(plan);
      try {
        const response = await w.post("activation-reconcile", {});
        const signed = await readFile(ppActFile, "utf8").catch(() => null);
        return { ...response, signed: signed !== null };
      } finally {
        await w.rt.close();
      }
    };
    const registered = ctx.regReceipt.blockNumber;
    const gone = hashText("a block the network replaced") as Hex;
    const present = await ctx.client.getBlock({ blockNumber: registered - 1n });
    const moved = await activateRecorded(registered, gone, true);
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal(moved.signed, true);
    // Evidence recorded at safe is final, and a recorded block that is still
    // on the chain contradicts the receipt.
    for (const [number, hash, provisional] of [[registered, gone, false], [present.number, present.hash, true]] as const) {
      const refused = await activateRecorded(number, hash, provisional);
      assert.deepEqual([refused.status, refused.json.code, refused.signed], [503, "install_chain_reorganized", false]);
    }

    // Direct unit check on authenticateWeb2Enrollment coded 503.
    await assert.rejects(
      () =>
        authenticateWeb2Enrollment(ctx.chain, {
          ...ctx.draftRegistered,
          enrollment: {
            ...ctx.draftRegistered.enrollment,
            operations: [
              {
                kind: "registration",
                state: "consumed",
                transactionHash: ("0x" + "8".repeat(64)) as Hex,
                receipt: {
                  transactionHash: ("0x" + "8".repeat(64)) as Hex,
                  blockNumber: String(ctx.regReceipt.blockNumber),
                  blockHash: ctx.regReceipt.blockHash.toLowerCase() as Hex,
                },
              },
            ],
          },
        }),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "original_install_transaction_unavailable" &&
        err.status === 503,
    );
    } finally {
      await prod.closeControl();
    }
  },
);

test(
  "confirmed rev-2 pending Approval 4 restart recovery without web2-private-practice-activation.json (and fail-closed tamper refusal)",
  { timeout: 60_000 },
  async (t) => {
    const baseTmp = await releaseSafeTempRoot();
    const work = await mkdtemp(join(baseTmp, "web2-pending-pp-"));
    t.after(async () => {
      await restoreWritable(work);
      await rm(work, { recursive: true, force: true });
    });

    const ipfs = await createHttpIpfsGateway();
    t.after(() => ipfs.close());
    const anvil = await startAnvil();
    t.after(() => anvil.close());

    const origin = "https://pending-pp.web2.example";
    const ctx = await deployChainAndCommunity(anvil, ipfs, {
      origin,
      name: "Pending Activation Community",
      managedOrigin: "https://managed.web2.example",
    });
    const { trust, pkcs8 } = makeEd25519Issuer();
    const bootstrap = await createMinimalBootstrap(work, trust, pkcs8);

    const stateBase = join(work, "state");
    const runtimeBase = join(work, "runtime");
    const bindDir = join(stateBase, "bind");
    const admissionDir = join(stateBase, "admission");
    const wizardDir = join(work, "wizard");
    const leaseDir = join(work, "lease");
    const dockerConfig = join(work, "docker-cfg");
    const dockerResources = join(work, "docker-res");
    const dockerOut = join(work, "docker-out");
    const maintDir = join(work, "maint");
    for (const d of [
      stateBase,
      runtimeBase,
      bindDir,
      admissionDir,
      wizardDir,
      leaseDir,
      dockerConfig,
      dockerResources,
      dockerOut,
      maintDir,
      join(stateBase, "db"),
      join(stateBase, "obj"),
      join(stateBase, "jobs"),
      join(stateBase, "sched"),
      join(stateBase, "ready"),
      join(stateBase, "operator"),
      join(stateBase, "dance-renderer"),
    ]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
    }

    const dockerSock = join(runtimeBase, "docker.sock");
    const sockSrv = createNetServer();
    await new Promise<void>((resolve) => sockSrv.listen(dockerSock, resolve));
    t.after(() => new Promise<void>((r) => sockSrv.close(() => r())));
    const dockerSockReal = await realpath(dockerSock);

    const hostInstallationId = "pending-pp-1";
    const daemonId = "pending-daemon-1";
    const networkId = "2".repeat(64);
    const fakeDocker = await createFakeDocker(work, {
      installationId: hostInstallationId,
      daemonId,
      networkId,
      containerName: "pending-app",
      imageId: bootstrap.body.imageId,
      mounts: [
        { source: stateBase, target: stateBase, readOnly: false },
        { source: runtimeBase, target: runtimeBase, readOnly: false },
      ],
      argv: [
        join(bootstrap.body.root, "toolchain/node"),
        join(bootstrap.body.root, "full-launch.mjs"),
        join(bindDir, "web2-launch.json"),
      ],
      user: "1000:1000",
    });

    const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
    const hostFingerprint = canonicalDigest({
      machineId,
      daemonId,
      installationId: hostInstallationId,
      stateRoot: stateBase,
    });
    const durableScope = "b".repeat(64);
    const template = ctx.makePrivatePracticePolicy(stateBase);
    const nowMs = Date.now();
    const policyBody: Web2RuntimeBindingPolicy = {
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: bootstrap.body.artifactDigest,
      bootstrapSourceDigest: bootstrap.body.sourceDigest,
      installationId: hostInstallationId,
      generation: 1,
      issuedAt: nowMs - 60_000,
      expiresAt: nowMs + 3_600_000,
      origin,
      hostFingerprint,
      preassignedCommunityKey: ctx.communityKey,
      privatePracticeTemplate: template,
      graph: {
        installationId: hostInstallationId,
        durableScope,
        releaseRoot: bootstrap.body.root,
        schemaPath: join(bootstrap.body.root, "workerd.capnp"),
        stateRoots: {
          configuration: bindDir,
          database: join(stateBase, "db"),
          objects: join(stateBase, "obj"),
          jobs: join(stateBase, "jobs"),
          scheduler: join(stateBase, "sched"),
          readiness: join(stateBase, "ready"),
        },
        socket: join(runtimeBase, "control.sock"),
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
        queueConfiguration: { scope: durableScope },
        maintenanceConfiguration: { scope: durableScope },
        allowedOrigins: [origin],
        secretBindings: [],
        listenAddress: "127.0.0.1:18443",
        tls: {
          keyFile: join(stateBase, "tls.key"),
          certificateFile: join(stateBase, "tls.crt"),
        },
        migrationPlanFile: join(bootstrap.body.root, "migration-plan.json"),
        probePlanFile: join(stateBase, "probe.json"),
        readbackKeyFile: join(stateBase, "readback.key"),
      },
      target: {
        installationId: hostInstallationId,
        daemonId,
        docker: fakeDocker.docker,
        dockerSha256: fakeDocker.dockerSha256,
        socket: dockerSockReal,
        dockerConfig,
        stateRoot: stateBase,
        resourceDirectory: dockerResources,
        outputDirectory: dockerOut,
        cwd: work,
        environment: { HOME: process.env.HOME, PATH: "/usr/bin:/bin", TZ: "UTC" },
        maintenanceDirectory: maintDir,
        allowedReadOnlyRoots: [bootstrap.body.root],
        allowedWritableRoots: [stateBase, runtimeBase],
        hostWriters: [],
        containers: [
          {
            key: "application",
            name: "pending-app",
            imageId: bootstrap.body.imageId,
            configurationDigest: fakeDocker.configurationDigest,
            ingress: true,
            user: "1000:1000",
            roles: ["application"],
            network: networkId,
            argv: [
              join(bootstrap.body.root, "toolchain/node"),
              join(bootstrap.body.root, "full-launch.mjs"),
              join(bindDir, "web2-launch.json"),
            ],
            ports: [{ ip: "127.0.0.1", host: 18443, container: 18443 }],
            mounts: [
              { source: stateBase, target: stateBase, readOnly: false },
              { source: runtimeBase, target: runtimeBase, readOnly: false },
            ],
          },
        ],
      },
      ingress: {
        schema: "pirate.linux-public-ingress/1",
        origin,
        upstream: "https://127.0.0.1:18443",
        upstreamServerName: "upstream.test",
        upstreamCaFile: join(stateBase, "ca.crt"),
        upstreamCaSha256: "e".repeat(64),
        executable: "/usr/bin/caddy",
        executableSha256: "f".repeat(64),
        configurationFile: join(stateBase, "Caddyfile"),
        dataDirectory: join(stateBase, "caddy"),
        httpPort: 18080,
        httpsPort: 18444,
        tls: { kind: "local-fixture-ca" },
      },
      currentAdmissionFile: join(admissionDir, "web2-host-admission.json"),
      bindingDirectory: bindDir,
      nativeRuntimeDirectory: runtimeBase,
    };
    const signedPolicy = signRecord(policyBody, trust, pkcs8);

    const selfIdentity = await processIdentity(process.pid);
    assert(selfIdentity);
    const lease = await acquireOperation(
      leaseDir,
      "pending-lease",
      hostInstallationId,
      { kind: "test-pending" },
      selfIdentity.pidNamespace,
    );
    t.after(() => lease.release().catch(() => {}));

    const binder1 = await createWeb2RuntimeBinder(
      {
        bootstrap: bootstrap.signed,
        trust,
        policy: signedPolicy,
        lease,
        chain: ctx.chain,
        now: Date.now,
        signRelease: async (body) => signRecord(body, trust, pkcs8),
        signApplicationRelease: async (body) => signRecord(body, trust, pkcs8),
        signAdmission: async (body) => signRecord(body, trust, pkcs8),
        signProfile: async (body) => signRecord(body, trust, pkcs8),
      },
      wizardDir,
    );
    await binder1.bind(ctx.draftRegistered);

    const actSetup = await createWeb2ActivationSetup(wizardDir, {
      activation: {
        template,
        chain: ctx.chain,
        activate: async () => {
          throw new Error("simulated crash before writing activation file");
        },
      },
      pinConfiguration: async (pin) => {
        ipfs.put(pin.uri, pin.bytes);
      },
      now: () => Math.floor(Date.now() / 1000),
    });
    await actSetup.act("activation-prepare", {}, ctx.draftRegistered);
    const preparedAct = actSetup.snapshot()!;
    const beforeActivation = (await ctx.client.getBlock()).number;
    const publishTxHash = await ctx.controllerWallet.sendTransaction({
      to: preparedAct.batch!.calls[0].address,
      data: preparedAct.batch!.calls[0].data,
      value: 0n,
    });
    await ctx.client.waitForTransactionReceipt({ hash: publishTxHash });
    const danceTxHash = await ctx.controllerWallet.sendTransaction({
      to: preparedAct.batch!.calls[1].address,
      data: preparedAct.batch!.calls[1].data,
      value: 0n,
    });
    await ctx.client.waitForTransactionReceipt({ hash: danceTxHash });
    await anvil.mineSync(3);
    await assert.rejects(
      () =>
        actSetup.act(
          "activation-confirm",
          {
            transactionHash: publishTxHash.toLowerCase(),
            requestDigest: preparedAct.requestDigest,
          },
          ctx.draftRegistered,
        ),
      /simulated crash/,
    );

    const ppActFile = join(admissionDir, "web2-private-practice-activation.json");
    const sidecarPath = join(wizardDir, "web2-activation-sidecar.json");
    const validSidecarText = await readFile(sidecarPath, "utf8");
    const validSidecar = JSON.parse(validSidecarText);
    assert.equal(validSidecar.confirmedOnChain, true);
    assert.equal(validSidecar.activationPending, true);
    assert.equal(validSidecar.live, false);

    await t.test("the Approval 4 check accepts its own confirmed transaction before safe reaches it", async () => {
      // The registration is safe and only the activation is not.
      assert(ctx.regReceipt.blockNumber <= beforeActivation);
      anvil.freezeSafe(beforeActivation);
      const dockerState = join(work, "fake-docker-state.json");
      const absent = await readFile(dockerState, "utf8");
      const containerId = "c".repeat(64);
      const containerRecord = join(dockerResources, evidenceId("application") + ".json");
      // The same call again reverts, in a block that is also ahead of safe.
      const revertedTxHash = await ctx.controllerWallet.sendTransaction({
        to: preparedAct.batch!.calls[0].address,
        data: preparedAct.batch!.calls[0].data,
        value: 0n,
        gas: 3_000_000n,
      });
      const reverted = await ctx.client.waitForTransactionReceipt({ hash: revertedTxHash });
      assert.equal(reverted.status, "reverted");
      assert(reverted.blockNumber > beforeActivation);
      let replacedBlock = false;
      const client: typeof ctx.client = {
        ...ctx.client,
        getTransactionReceipt: async (args) => {
          const receipt = await ctx.client.getTransactionReceipt(args);
          return replacedBlock && args.hash === publishTxHash.toLowerCase()
            ? { ...receipt, blockHash: ("0x" + "8".repeat(64)) as Hex }
            : receipt;
        },
      };
      const service = await createWeb2BootstrapInstallation(
        {
          bootstrap: bootstrap.signed,
          trust,
          policy: signedPolicy,
          lease,
          chain: { ...ctx.chain, client },
          now: Date.now,
          signRelease: async (body) => signRecord(body, trust, pkcs8),
          signApplicationRelease: async (body) => signRecord(body, trust, pkcs8),
          signAdmission: async (body) => signRecord(body, trust, pkcs8),
          signProfile: async (body) => signRecord(body, trust, pkcs8),
        },
        wizardDir,
      );
      const startIntent = join(bindDir, "web2-start-intent.json");
      const refused = (error: unknown) =>
        error instanceof CommunityError &&
        error.code === "install_current_authority_changed" &&
        error.status === 409;
      try {
        const { planId, planDigest } = await service.port.prepare(ctx.draftRegistered);
        // A started application, so the check also reads the installation.
        await writeFile(startIntent, canonical({ planId, planDigest }) + "\n", { mode: 0o600 });
        await writeFile(containerRecord, canonical({ id: containerId, key: "application" }) + "\n", { mode: 0o600 });
        await writeFile(dockerState, JSON.stringify({
          exists: true, running: true, containerId, starts: 1, stops: 0,
        }));
        const check = () => service.port.checkPrivatePracticeActivation!({ planId, planDigest });

        await check();
        assert.equal((await ctx.client.getBlock({ blockTag: "safe" })).number, beforeActivation);

        // Without that proof the check stays at safe, where revision one is current.
        await rm(sidecarPath);
        await assert.rejects(check, refused, "no saved transaction");
        for (const [label, changed] of [
          ["another transaction ahead of safe", { transactionHash: danceTxHash.toLowerCase() }],
          ["another community's activation", { communityId: "0x" + "7".repeat(64) }],
          ["another configuration", { configurationSha256: "0x" + "1".repeat(64) }],
          ["reverted transaction, and no approval is safe", { transactionHash: revertedTxHash.toLowerCase() }],
          ["transaction no longer on the chain, and no approval is safe", { transactionHash: "0x" + "9".repeat(64) }],
          ["wrong learning contract", { learningRecords: "0x000000000000000000000000000000000000beef" }],
        ] as const) {
          await writeFile(sidecarPath, canonical({ ...validSidecar, ...changed }) + "\n", { mode: 0o600 });
          await assert.rejects(check, refused, label);
        }
        await writeFile(sidecarPath, validSidecarText, { mode: 0o600 });
        replacedBlock = true;
        await assert.rejects(check, refused, "transaction moved to a replaced block");
        replacedBlock = false;

        // An activation never vouches for its registration.
        anvil.freezeSafe(ctx.regReceipt.blockNumber - 1n);
        await assert.rejects(check, (error: unknown) =>
          error instanceof CommunityError &&
          error.code === "original_install_registration_not_safe" &&
          error.status === 503, "registration not settled");
        anvil.freezeSafe(beforeActivation);

        // Once safe covers the activation, the same saved transaction still
        // passes, and the installation still refuses without it.
        anvil.freezeSafe(false);
        await check();
        // The recorded transaction failed or never landed, and another one did
        // exactly what was prepared here. The site must not stay down for it.
        for (const transactionHash of [revertedTxHash.toLowerCase(), "0x" + "9".repeat(64)]) {
          await writeFile(sidecarPath, canonical({ ...validSidecar, transactionHash }) + "\n", { mode: 0o600 });
          await check();
          for (const changed of [
            { learningRecords: "0x000000000000000000000000000000000000beef" },
            { configurationSha256: "0x" + "1".repeat(64) },
            { expiresAtSeconds: validSidecar.expiresAtSeconds + 1 },
          ]) {
            await writeFile(sidecarPath, canonical({ ...validSidecar, transactionHash, ...changed }) + "\n", { mode: 0o600 });
            await assert.rejects(check, refused, JSON.stringify(changed));
          }
        }
        // One that succeeded and is not the approval stays refused.
        await writeFile(sidecarPath, canonical({ ...validSidecar, transactionHash: danceTxHash.toLowerCase() }) + "\n", { mode: 0o600 });
        await assert.rejects(check, refused, "another transaction");
        // The browser may never have reported it. The chain then names it, and
        // only for exactly the approval that was prepared here.
        const unreported = { ...validSidecar, transactionHash: null, confirmedOnChain: false, activationPending: false };
        for (const [changed, passes] of [
          [{}, true],
          [{ configurationSha256: "0x" + "1".repeat(64) }, false],
          [{ expiresAtSeconds: validSidecar.expiresAtSeconds + 1 }, false],
        ] as const) {
          await writeFile(sidecarPath, canonical({ ...unreported, ...changed }) + "\n", { mode: 0o600 });
          if (passes) await check();
          else await assert.rejects(check, refused, JSON.stringify(changed));
        }
        await rm(sidecarPath);
        await assert.rejects(check, refused, "settled without a saved transaction");
      } finally {
        anvil.freezeSafe(false);
        await service.shutdownService();
        await writeFile(sidecarPath, validSidecarText, { mode: 0o600 });
        await writeFile(dockerState, absent);
        await rm(containerRecord, { force: true });
        await rm(startIntent, { force: true });
        await rm(join(bindDir, "web2-original.json"), { force: true });
      }
    });

    // Positive checks.
    const verified = await readConfirmedPendingPrivatePracticeActivation({
      wizardDirectory: wizardDir,
      privatePracticeActivationFile: ppActFile,
      privatePracticeTemplate: template,
      draft: ctx.draftRegistered,
      chain: ctx.chain,
    });
    assert(verified !== null);
    assert.equal(verified.configurationRevision, 2);
    assert.equal(verified.activationTransactionHash, publishTxHash.toLowerCase());
    assert.equal(verified.learningRecords, ctx.learningResults);

    const binderRestart = await createWeb2RuntimeBinder(
      {
        bootstrap: bootstrap.signed,
        trust,
        policy: signedPolicy,
        lease,
        chain: ctx.chain,
        now: Date.now,
        signRelease: async (body) => signRecord(body, trust, pkcs8),
        signApplicationRelease: async (body) => signRecord(body, trust, pkcs8),
        signAdmission: async (body) => signRecord(body, trust, pkcs8),
        signProfile: async (body) => signRecord(body, trust, pkcs8),
      },
      wizardDir,
    );
    await assert.rejects(
      () => binderRestart.retained(),
      /install_current_authority_changed/,
    );
    const resumedHost = await binderRestart.retained(undefined, {
      allowPendingActivation: true,
    });
    assert(resumedHost !== null);

    const svc = await createWeb2BootstrapInstallation(
      {
        bootstrap: bootstrap.signed,
        trust,
        policy: signedPolicy,
        lease,
        chain: ctx.chain,
        now: Date.now,
        signRelease: async (body) => signRecord(body, trust, pkcs8),
        signApplicationRelease: async (body) => signRecord(body, trust, pkcs8),
        signAdmission: async (body) => signRecord(body, trust, pkcs8),
        signProfile: async (body) => signRecord(body, trust, pkcs8),
      },
      wizardDir,
      new AbortController().signal,
    );
    // F5: before resumeOriginal attaches the runtime, all four methods throw
    // coded 503 CommunityError(original_web2_runtime_unavailable) rather than AssertionError.
    const dummySelection = {
      planId: "web2-" + ctx.enrollmentId.slice(2),
      planDigest: hashText("dummy-plan"),
      installationId: hostInstallationId,
      binding: {
        generation: 1,
        planId: "web2-" + ctx.enrollmentId.slice(2),
        durableScope,
        releaseArtifactDigest: bootstrap.body.artifactDigest as Hex,
        releaseSourceDigest: bootstrap.body.sourceDigest as Hex,
        targetDigest: hashText("dummy-target"),
        hostFingerprint,
      },
      summary: {
        name: ctx.draftRegistered.name,
        origin,
        communityId: ctx.communityId,
        controller: ctx.configRev1.controller,
        publisher: ctx.configRev1.publisher,
        registrationTransaction: ctx.regTxHash,
        verifiedListing: false,
        namesEnabled: false,
        learningEnabled: false,
        danceEnabled: false,
      },
    };
    const expectUnavailable503 = (err: unknown) =>
      err instanceof CommunityError &&
      err.code === "original_web2_runtime_unavailable" &&
      err.status === 503;
    await assert.rejects(
      () => svc.port.checkRegisteredApproval!(dummySelection, {} as never),
      expectUnavailable503,
    );
    await assert.rejects(
      () => svc.port.apply(dummySelection),
      expectUnavailable503,
    );
    await assert.rejects(
      () => svc.port.checkPublishingActivation!(dummySelection),
      expectUnavailable503,
    );
    await assert.rejects(
      () => svc.port.activatePublishing!(dummySelection, hashText("act")),
      expectUnavailable503,
    );
    await svc.resumeOriginal();
    await svc.shutdownService();

    // F4 positive: a host restarted during the Approval 4 safe-block window
    // persisted confirmedOnChain: false; once the safe block passes, chain
    // proof succeeds and restart boot recovers without deadlock.
    await writeFile(
      sidecarPath,
      canonical({ ...validSidecar, confirmedOnChain: false }) + "\n",
      { mode: 0o600 },
    );
    const verifiedUnflagged = await readConfirmedPendingPrivatePracticeActivation({
      wizardDirectory: wizardDir,
      privatePracticeActivationFile: ppActFile,
      privatePracticeTemplate: template,
      draft: ctx.draftRegistered,
      chain: ctx.chain,
    });
    assert(verifiedUnflagged !== null);
    assert.equal(verifiedUnflagged.configurationRevision, 2);
    assert.equal(
      verifiedUnflagged.activationTransactionHash,
      publishTxHash.toLowerCase(),
    );
    assert.equal(verifiedUnflagged.learningRecords, ctx.learningResults);
    const resumedUnflagged = await binderRestart.retained(undefined, {
      allowPendingActivation: true,
    });
    assert(resumedUnflagged !== null);
    const svcUnflagged = await createWeb2BootstrapInstallation(
      {
        bootstrap: bootstrap.signed,
        trust,
        policy: signedPolicy,
        lease,
        chain: ctx.chain,
        now: Date.now,
        signRelease: async (body) => signRecord(body, trust, pkcs8),
        signApplicationRelease: async (body) => signRecord(body, trust, pkcs8),
        signAdmission: async (body) => signRecord(body, trust, pkcs8),
        signProfile: async (body) => signRecord(body, trust, pkcs8),
      },
      wizardDir,
      new AbortController().signal,
    );
    await svcUnflagged.resumeOriginal();
    await svcUnflagged.shutdownService();
    await writeFile(sidecarPath, validSidecarText, { mode: 0o600 });

    // F4 negative: receipt txHash or blockHash disagreeing with
    // read.configurationEvidence.log must fail closed even if a receipt returns
    // a matching ConfigurationPublished log.
    const realPublishReceipt = await ctx.client.getTransactionReceipt({
      hash: publishTxHash,
    });
    const mismatchedTxHash = ("0x" + "9".repeat(64)) as Hex;
    await writeFile(
      sidecarPath,
      canonical({ ...validSidecar, transactionHash: mismatchedTxHash }) + "\n",
      { mode: 0o600 },
    );
    const chainWithMismatchedTxReceipt: Web2ChainAuthority = {
      ...ctx.chain,
      client: {
        ...ctx.chain.client,
        getTransactionReceipt: async (args) =>
          args.hash.toLowerCase() === mismatchedTxHash
            ? { ...realPublishReceipt, transactionHash: mismatchedTxHash }
            : ctx.chain.client.getTransactionReceipt(args),
      },
    };
    assert.equal(
      await readConfirmedPendingPrivatePracticeActivation({
        wizardDirectory: wizardDir,
        privatePracticeActivationFile: ppActFile,
        privatePracticeTemplate: template,
        draft: ctx.draftRegistered,
        chain: chainWithMismatchedTxReceipt,
      }),
      null,
      "mismatched txHash against read.configurationEvidence.log must fail closed",
    );
    await writeFile(sidecarPath, validSidecarText, { mode: 0o600 });
    const chainWithMismatchedBlockHash: Web2ChainAuthority = {
      ...ctx.chain,
      client: {
        ...ctx.chain.client,
        getTransactionReceipt: async (args) =>
          args.hash.toLowerCase() === publishTxHash.toLowerCase()
            ? { ...realPublishReceipt, blockHash: ("0x" + "8".repeat(64)) as Hex }
            : ctx.chain.client.getTransactionReceipt(args),
      },
    };
    assert.equal(
      await readConfirmedPendingPrivatePracticeActivation({
        wizardDirectory: wizardDir,
        privatePracticeActivationFile: ppActFile,
        privatePracticeTemplate: template,
        draft: ctx.draftRegistered,
        chain: chainWithMismatchedBlockHash,
      }),
      null,
      "mismatched blockHash against read.configurationEvidence.log must fail closed",
    );

    // Negative fail-closed tamper checks.
    for (const [label, mutated] of [
      ["live:true", { ...validSidecar, live: true }],
      ["confirmedOnChain:string", { ...validSidecar, confirmedOnChain: "true" }],
      ["wrong txHash", { ...validSidecar, transactionHash: ctx.regTxHash }],
      ["wrong sha256", { ...validSidecar, configurationSha256: "0x" + "1".repeat(64) }],
      ["wrong expiry", { ...validSidecar, expiresAtSeconds: validSidecar.expiresAtSeconds + 1 }],
      ["wrong learning", { ...validSidecar, learningRecords: "0x000000000000000000000000000000000000beef" }],
    ] as const) {
      await writeFile(sidecarPath, canonical(mutated) + "\n", { mode: 0o600 });
      assert.equal(
        await readConfirmedPendingPrivatePracticeActivation({
          wizardDirectory: wizardDir,
          privatePracticeActivationFile: ppActFile,
          privatePracticeTemplate: template,
          draft: ctx.draftRegistered,
          chain: ctx.chain,
        }),
        null,
        `tampered sidecar (${label}) must fail closed`,
      );
    }
    await writeFile(sidecarPath, validSidecarText, { mode: 0o644 });
    await chmod(sidecarPath, 0o644);
    assert.equal(
      await readConfirmedPendingPrivatePracticeActivation({
        wizardDirectory: wizardDir,
        privatePracticeActivationFile: ppActFile,
        privatePracticeTemplate: template,
        draft: ctx.draftRegistered,
        chain: ctx.chain,
      }),
      null,
      "world-readable sidecar must fail closed",
    );
    await chmod(sidecarPath, 0o600);
    await writeFile(
      sidecarPath,
      canonical({ ...validSidecar, live: true }) + "\n",
      { mode: 0o600 },
    );
    await assert.rejects(
      () => binderRestart.retained(undefined, { allowPendingActivation: true }),
      /install_current_authority_changed/,
    );

    await t.test("a host keeps an approval it accepted before the deadline", async () => {
      // Restore the disposable chain before registration. Omitting logs on
      // a registered Directory is a provider failure, not a vacant binding.
      assert.equal(await anvil.rpc("evm_revert", [ctx.beforeRegistration]), true);
      const { privatePracticeTemplate: _template, ...plain } = policyBody;
      let chainNow = BigInt(Math.floor(Date.now() / 1000));
      const open = async (name: string) => {
        const bindingDirectory = join(stateBase, name),
          admission = join(stateBase, name + "-admission");
        for (const directory of [bindingDirectory, admission])
          await mkdir(directory, { recursive: true, mode: 0o700 });
        return createWeb2RuntimeBinder(
          {
            bootstrap: bootstrap.signed,
            trust,
            policy: signRecord(
              {
                ...plain,
                bindingDirectory,
                currentAdmissionFile: join(admission, "web2-host-admission.json"),
                graph: {
                  ...plain.graph,
                  stateRoots: { ...plain.graph.stateRoots, configuration: bindingDirectory },
                },
              },
              trust,
              pkcs8,
            ),
            lease,
            chain: {
              ...ctx.chain,
              now: () => chainNow,
              maxSafeBlockAgeSeconds: 100_000n,
            },
            now: Date.now,
            signRelease: async (body) => signRecord(body, trust, pkcs8),
            signApplicationRelease: async (body) => signRecord(body, trust, pkcs8),
            signAdmission: async (body) => signRecord(body, trust, pkcs8),
            signProfile: async (body) => signRecord(body, trust, pkcs8),
          },
          wizardDir,
        );
      };
      await (await open("accepted")).bind(ctx.draftInstallFirst);
      chainNow = BigInt(ctx.enrollmentRecord.expiresAt) + 1n;
      const restarted = await open("accepted");
      assert(await restarted.retained());
      assert(await restarted.bind(ctx.draftInstallFirst));
      const late = await open("late");
      await assert.rejects(
        late.bind(ctx.draftInstallFirst),
        /install_enrollment_authorization_expired/,
      );
    });
  },
);

test(
  "real managed key agent signs rev-2 generation-2 install plans against verified private-practice binding and refuses modified or unbound successors",
  { timeout: 60_000 },
  async (t) => {
    const baseTmp = await releaseSafeTempRoot();
    const work = await mkdtemp(join(baseTmp, "web2-plan-sign-rev2-"));
    t.after(async () => {
      await restoreWritable(work);
      await rm(work, { recursive: true, force: true });
    });

    const ipfs = await createHttpIpfsGateway();
    t.after(() => ipfs.close());
    const anvil = await startAnvil();
    t.after(() => anvil.close());

    const origin = "https://plansign.web2.example";
    const ctx = await deployChainAndCommunity(anvil, ipfs, {
      origin,
      name: "Plan Sign Community",
      managedOrigin: "https://managed.web2.example",
    });
    const { trust, pkcs8 } = makeEd25519Issuer();
    const bootstrap = await createMinimalBootstrap(work, trust, pkcs8);

    const stateBase = join(work, "state");
    const runtimeBase = join(work, "runtime");
    const bindDir = join(stateBase, "bind");
    const admissionDir = join(stateBase, "admission");
    const wizardDir = join(work, "wizard");
    const agentDir = join(work, "key-agent");
    const handoffDir = join(work, "key-handoff");
    const leaseDir = join(work, "lease");
    const dockerConfig = join(work, "docker-cfg");
    const dockerResources = join(work, "docker-res");
    const dockerOut = join(work, "docker-out");
    const maintDir = join(work, "maint");
    for (const d of [
      stateBase,
      runtimeBase,
      bindDir,
      admissionDir,
      wizardDir,
      agentDir,
      handoffDir,
      leaseDir,
      dockerConfig,
      dockerResources,
      dockerOut,
      maintDir,
      join(stateBase, "db"),
      join(stateBase, "obj"),
      join(stateBase, "jobs"),
      join(stateBase, "sched"),
      join(stateBase, "ready"),
      join(stateBase, "operator"),
      join(stateBase, "dance-renderer"),
    ]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
    }

    const dockerSock = join(runtimeBase, "docker.sock");
    const sockSrv = createNetServer();
    await new Promise<void>((resolve) => sockSrv.listen(dockerSock, resolve));
    t.after(() => new Promise<void>((r) => sockSrv.close(() => r())));
    const dockerSockReal = await realpath(dockerSock);

    const hostInstallationId = "plan-sign-rev2-1";
    const daemonId = "plan-sign-daemon-1";
    const networkId = "3".repeat(64);
    const fakeDocker = await createFakeDocker(work, {
      installationId: hostInstallationId,
      daemonId,
      networkId,
      containerName: "plansign-app",
      imageId: bootstrap.body.imageId,
      mounts: [
        { source: stateBase, target: stateBase, readOnly: false },
        { source: runtimeBase, target: runtimeBase, readOnly: false },
      ],
      argv: [
        join(bootstrap.body.root, "toolchain/node"),
        join(bootstrap.body.root, "full-launch.mjs"),
        join(bindDir, "web2-launch.json"),
      ],
      user: "1000:1000",
    });

    const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
    const hostFingerprint = canonicalDigest({
      machineId,
      daemonId,
      installationId: hostInstallationId,
      stateRoot: stateBase,
    });
    const durableScope = "c".repeat(64);
    const ppPolicy = ctx.makePrivatePracticePolicy(stateBase);

    const configRev2 = validateWeb2Configuration(
      {
        ...structuredClone(ctx.configRev1),
        configurationRevision: 2,
        learningRecords: ctx.learningResults,
      },
      parseWeb2ProfileDocument(ctx.directoryProfile),
    );
    const rev2Bytes = new TextEncoder().encode(canonical(configRev2));
    const rev2Pin = await preparePin(rev2Bytes, "application/json");
    ipfs.put(rev2Pin.uri, rev2Bytes);
    const pubRev2Tx = await ctx.controllerWallet.sendTransaction({
      to: ctx.directory,
      data: encodeFunctionData({
        abi: directoryV3Abi,
        functionName: "configureHostedCommunity",
        args: [
          ctx.communityId,
          1n,
          {
            controller: ctx.configRev1.controller,
            publisher: ctx.configRev1.publisher,
            operatorPayments: ctx.configRev1.operatorPayments,
            learningRecords: ctx.learningResults,
            sha256Digest: hashJson(configRev2),
            uri: rev2Pin.uri,
          },
          hashText(configRev2.app.origin),
        ],
      }),
    });
    await ctx.client.waitForTransactionReceipt({ hash: pubRev2Tx });
    await anvil.mineSync(3);

    const nowMs = Date.now();
    const policyBody: Web2RuntimeBindingPolicy = {
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: bootstrap.body.artifactDigest,
      bootstrapSourceDigest: bootstrap.body.sourceDigest,
      installationId: hostInstallationId,
      generation: 2,
      issuedAt: nowMs - 60_000,
      expiresAt: nowMs + 3_600_000,
      origin,
      hostFingerprint,
      privatePractice: ppPolicy,
      graph: {
        installationId: hostInstallationId,
        durableScope,
        releaseRoot: bootstrap.body.root,
        schemaPath: join(bootstrap.body.root, "workerd.capnp"),
        stateRoots: {
          configuration: bindDir,
          database: join(stateBase, "db"),
          objects: join(stateBase, "obj"),
          jobs: join(stateBase, "jobs"),
          scheduler: join(stateBase, "sched"),
          readiness: join(stateBase, "ready"),
        },
        socket: join(runtimeBase, "control.sock"),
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
        queueConfiguration: { scope: durableScope },
        maintenanceConfiguration: { scope: durableScope },
        allowedOrigins: [origin],
        secretBindings: [],
        listenAddress: "127.0.0.1:18443",
        tls: {
          keyFile: join(stateBase, "tls.key"),
          certificateFile: join(stateBase, "tls.crt"),
        },
        migrationPlanFile: join(bootstrap.body.root, "migration-plan.json"),
        probePlanFile: join(stateBase, "probe.json"),
        readbackKeyFile: join(stateBase, "readback.key"),
      },
      target: {
        installationId: hostInstallationId,
        daemonId,
        docker: fakeDocker.docker,
        dockerSha256: fakeDocker.dockerSha256,
        socket: dockerSockReal,
        dockerConfig,
        stateRoot: stateBase,
        resourceDirectory: dockerResources,
        outputDirectory: dockerOut,
        cwd: work,
        environment: { HOME: process.env.HOME, PATH: "/usr/bin:/bin", TZ: "UTC" },
        maintenanceDirectory: maintDir,
        allowedReadOnlyRoots: [bootstrap.body.root],
        allowedWritableRoots: [stateBase, runtimeBase],
        hostWriters: [],
        containers: [
          {
            key: "application",
            name: "plansign-app",
            imageId: bootstrap.body.imageId,
            configurationDigest: fakeDocker.configurationDigest,
            ingress: true,
            user: "1000:1000",
            roles: ["application"],
            network: networkId,
            argv: [
              join(bootstrap.body.root, "toolchain/node"),
              join(bootstrap.body.root, "full-launch.mjs"),
              join(bindDir, "web2-launch.json"),
            ],
            ports: [{ ip: "127.0.0.1", host: 18443, container: 18443 }],
            mounts: [
              { source: stateBase, target: stateBase, readOnly: false },
              { source: runtimeBase, target: runtimeBase, readOnly: false },
            ],
          },
        ],
      },
      ingress: {
        schema: "pirate.linux-public-ingress/1",
        origin,
        upstream: "https://127.0.0.1:18443",
        upstreamServerName: "upstream.test",
        upstreamCaFile: join(stateBase, "ca.crt"),
        upstreamCaSha256: "e".repeat(64),
        executable: "/usr/bin/caddy",
        executableSha256: "f".repeat(64),
        configurationFile: join(stateBase, "Caddyfile"),
        dataDirectory: join(stateBase, "caddy"),
        httpPort: 18080,
        httpsPort: 18444,
        tls: { kind: "local-fixture-ca" },
      },
      currentAdmissionFile: join(admissionDir, "web2-host-admission.json"),
      bindingDirectory: bindDir,
      nativeRuntimeDirectory: runtimeBase,
    };
    const signedPolicy = signRecord(policyBody, trust, pkcs8);
    const policyFile = join(work, "gen2-policy.json");
    await writeFile(policyFile, canonical(signedPolicy) + "\n", { mode: 0o600 });

    const selfIdentity = await processIdentity(process.pid);
    assert(selfIdentity);
    const lease = await acquireOperation(
      leaseDir,
      "plan-sign-lease",
      hostInstallationId,
      { kind: "plan-sign-test" },
      selfIdentity.pidNamespace,
    );
    t.after(() => lease.release().catch(() => {}));

    const binder = await createWeb2RuntimeBinder(
      {
        bootstrap: bootstrap.signed,
        trust,
        policy: signedPolicy,
        lease,
        chain: ctx.chain,
        now: Date.now,
        signRelease: async (body) => signRecord(body, trust, pkcs8),
        signApplicationRelease: async (body) => signRecord(body, trust, pkcs8),
        signAdmission: async (body) => signRecord(body, trust, pkcs8),
        signProfile: async (body) => signRecord(body, trust, pkcs8),
      },
      wizardDir,
    );
    await binder.bind(ctx.draftRegistered);

    const targetDigest = web2TargetDigest(
      policyBody.target,
      policyBody.ingress,
      policyBody.nativeRuntimeDirectory,
    );
    const boundRuntimeFile = join(bindDir, "web2-bound-runtime.json");
    const signingKeyFile = join(agentDir, "issuer.pkcs8");
    await writeFile(signingKeyFile, pkcs8, { mode: 0o600 });
    const authKey = randomBytes(32);
    const agentSock = join(agentDir, "agent.sock");
    const regAuthority = {
      registrar: registrarAccount.address.toLowerCase() as Address,
      registrarRevision: "1",
      maxSafeBlockAgeSeconds: "600",
    };

    const planAdmission: Extract<
      Web2SigningAdmission,
      { purpose: "install-plan" }
    > = {
      purpose: "install-plan",
      generation: 2,
      durableScope,
      releaseArtifactDigest: bootstrap.body.artifactDigest,
      releaseSourceDigest: bootstrap.body.sourceDigest,
      targetDigest,
      hostFingerprint,
      registeredPlan: {
        currentAdmissionFile: policyBody.currentAdmissionFile,
        boundRuntimeFile,
        registrationAuthority: regAuthority,
        bindingPolicyFile: policyFile,
      },
    };
    const keyAgent = await startManagedKeyAgent({
      socket: agentSock,
      directory: agentDir,
      installationId: hostInstallationId,
      authenticationKey: authKey,
      lease,
      keys: [],
      signingKeyFile,
      trust,
      permittedProfileDigests: new Set(),
      web2Signing: {
        directory: handoffDir,
        admissions: [planAdmission],
      },
      capturedRoots: [],
    });
    t.after(() => keyAgent.close());

    const keyClient = await createManagedKeyClient({
      socket: agentSock,
      installationId: hostInstallationId,
      authenticationKey: authKey,
      lease,
      web2SigningDirectory: handoffDir,
    });
    t.after(() => keyClient.dispose());

    const safeBlock = await ctx.client.getBlock({ blockTag: "safe" });
    const planId = "web2-" + ctx.enrollmentId.slice(2);
    const validRev2Plan: Web2InstallPlan = {
      schema: "pirate.linux-web2-install-plan/1",
      planId,
      installationId: hostInstallationId,
      durableScope,
      generation: 2,
      draft: ctx.draftRegistered,
      releaseArtifactDigest: bootstrap.body.artifactDigest,
      releaseSourceDigest: bootstrap.body.sourceDigest,
      targetDigest,
      hostFingerprint,
      enrollment: {
        schema: "pirate.linux-web2-enrollment-evidence/1",
        transactionHash: ctx.regTxHash,
        registrationBlock: String(ctx.regReceipt.blockNumber),
        registrationBlockHash: ctx.regReceipt.blockHash.toLowerCase() as Hex,
        safeBlock: String(safeBlock.number),
        safeBlockHash: safeBlock.hash.toLowerCase() as Hex,
        observedAt: String(Math.floor(Date.now() / 1000)),
        configurationRevision: 2,
        configurationSha256: canonicalDigest(configRev2),
      },
      registrationAuthority: regAuthority,
    };

    // 1. Positive: real key agent signs valid rev-2 gen-2 plan via bound.release.
    const signedPlan = (await keyClient.signWeb2Record({
      purpose: "install-plan",
      body: validRev2Plan,
      generation: 2,
    })) as SignedRecord<Web2InstallPlan>;
    assert.equal(
      canonical(verifyRecord(signedPlan, trust)),
      canonical(validRev2Plan),
    );

    // 2. Negative: modified non-learning field in rev-2 configurationSha256 refused.
    await assert.rejects(
      () =>
        keyClient.signWeb2Record({
          purpose: "install-plan",
          body: {
            ...validRev2Plan,
            enrollment: {
              ...validRev2Plan.enrollment,
              configurationSha256: canonicalDigest({
                ...configRev2,
                app: { ...configRev2.app, label: "Tampered Label" },
              }),
            },
          },
          generation: 2,
        }),
      /^Error: web2_plan_successor_configuration_changed$/,
    );

    // 3. Negative: mismatched learningRecords contract refused.
    await assert.rejects(
      () =>
        keyClient.signWeb2Record({
          purpose: "install-plan",
          body: {
            ...validRev2Plan,
            enrollment: {
              ...validRev2Plan.enrollment,
              configurationSha256: canonicalDigest({
                ...configRev2,
                learningRecords: "0x000000000000000000000000000000000000cafe",
              }),
            },
          },
          generation: 2,
        }),
      /^Error: web2_plan_successor_configuration_changed$/,
    );

    // 4. Negative: mismatched configurationRevision (3 vs policy 2) refused.
    await assert.rejects(
      () =>
        keyClient.signWeb2Record({
          purpose: "install-plan",
          body: {
            ...validRev2Plan,
            enrollment: {
              ...validRev2Plan.enrollment,
              configurationRevision: 3,
              configurationSha256: canonicalDigest({
                ...configRev2,
                configurationRevision: 3,
              }),
            },
          },
          generation: 2,
        }),
      /^Error: web2_plan_successor_revision_changed$/,
    );

    // 5. Negative: installation-authorization/1 at rev 2 refused.
    await assert.rejects(() =>
      verifyWeb2PlanForSigning(
        {
          ...validRev2Plan,
          draft: ctx.draftInstallFirst,
          enrollment: {
            schema: "pirate.linux-web2-installation-authorization/1",
            enrollmentId: ctx.enrollmentId,
            controller: ctx.configRev1.controller,
            enrollmentSha256: canonicalDigest(ctx.enrollmentRecord),
            expiresAt: String(ctx.enrollmentRecord.expiresAt),
            safeBlock: String(safeBlock.number),
            safeBlockHash: safeBlock.hash.toLowerCase() as Hex,
            observedAt: String(Math.floor(Date.now() / 1000)),
            configurationRevision: 2,
            configurationSha256: canonicalDigest(configRev2),
          },
        },
        planAdmission,
        trust,
        handoffDir,
      ),
    );

    // 6. Negative: Song-only bound.release (no privatePractice bindings) refuses rev-2 evidence.
    const boundObj = await readPrivateJSON<{
      schema: string;
      intent: { policyDigest: string };
      release: SignedRecord<FullRelease>;
      applicationRelease: SignedRecord<unknown>;
    }>(boundRuntimeFile);
    const fullBody = verifyRecord(boundObj.release, trust);
    const strippedRelease: FullRelease = {
      ...fullBody,
      graph: {
        ...fullBody.graph,
        applicationBindings: fullBody.graph.applicationBindings.filter(
          (b) =>
            b.name !== "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON" &&
            b.name !== "STUDY_PRIVATE_V5_PROFILE" &&
            b.name !== "DANCE_PRIVATE_V2_SOURCE_JSON" &&
            b.name !== "DANCE_PRIVATE_V2_POLICY_JSON",
        ),
      },
    };
    const songOnlyBoundPath = join(work, "song-only-bound.json");
    await writeFile(
      songOnlyBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        intent: boundObj.intent,
        release: signRecord(strippedRelease, trust, pkcs8),
        applicationRelease: signRecord(
          web2ApplicationReleaseBody(strippedRelease),
          trust,
          pkcs8,
        ),
      }),
      { mode: 0o600 },
    );
    await assert.rejects(() =>
      verifyWeb2PlanForSigning(
        validRev2Plan as unknown as Record<string, unknown>,
        {
          ...planAdmission,
          registeredPlan: {
            ...planAdmission.registeredPlan!,
            boundRuntimeFile: songOnlyBoundPath,
          },
        },
        trust,
        handoffDir,
      ),
    );

    // 7. Positive fallback: when bound.release is omitted, signed registeredPlan.bindingPolicyFile
    //    matching intent.policyDigest + installationId + generation + hostFingerprint is accepted.
    const policyFallbackBoundPath = join(work, "policy-fallback-bound.json");
    await writeFile(
      policyFallbackBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        intent: boundObj.intent,
        applicationRelease: boundObj.applicationRelease,
      }),
      { mode: 0o600 },
    );
    await verifyWeb2PlanForSigning(
      validRev2Plan as unknown as Record<string, unknown>,
      {
        ...planAdmission,
        registeredPlan: {
          ...planAdmission.registeredPlan!,
          boundRuntimeFile: policyFallbackBoundPath,
          bindingPolicyFile: policyFile,
        },
      },
      trust,
      handoffDir,
    );

    // 8. F1 negative: omitting registeredPlan.bindingPolicyFile must fail closed
    //    on any revision change even when bound.release is validly signed.
    const { bindingPolicyFile: _omittedPolicy, ...registeredPlanNoPolicy } =
      planAdmission.registeredPlan!;
    await assert.rejects(() =>
      verifyWeb2PlanForSigning(
        validRev2Plan as unknown as Record<string, unknown>,
        {
          ...planAdmission,
          registeredPlan: registeredPlanNoPolicy,
        },
        trust,
        handoffDir,
      ),
    );

    // 9. F1 negative: validly signed bound.release disagreeing with bindingPolicyFile's
    //    learningContract must be refused for both the policy's and the attacker's contract.
    const attackerLearning = "0x000000000000000000000000000000000000cafe" as Address;
    const mismatchedLearningRelease: FullRelease = {
      ...fullBody,
      graph: {
        ...fullBody.graph,
        applicationBindings: fullBody.graph.applicationBindings.map((b) => {
          if (b.name === "STUDY_PRIVATE_V5_PROFILE" && b.text) {
            const parsed = JSON.parse(b.text) as Record<string, unknown>;
            return {
              ...b,
              text: JSON.stringify({ ...parsed, contract: attackerLearning }),
            };
          }
          if (b.name === "DANCE_PRIVATE_V2_SOURCE_JSON" && b.text) {
            const parsed = JSON.parse(b.text) as {
              pin: Record<string, unknown>;
              [k: string]: unknown;
            };
            return {
              ...b,
              text: JSON.stringify({
                ...parsed,
                pin: { ...parsed.pin, learningRecords: attackerLearning },
              }),
            };
          }
          return b;
        }),
      },
    };
    const mismatchedLearningBoundPath = join(
      work,
      "mismatched-learning-bound.json",
    );
    await writeFile(
      mismatchedLearningBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        intent: boundObj.intent,
        release: signRecord(mismatchedLearningRelease, trust, pkcs8),
        applicationRelease: signRecord(
          web2ApplicationReleaseBody(mismatchedLearningRelease),
          trust,
          pkcs8,
        ),
      }),
      { mode: 0o600 },
    );
    const mismatchedLearningAdmission = {
      ...planAdmission,
      registeredPlan: {
        ...planAdmission.registeredPlan!,
        boundRuntimeFile: mismatchedLearningBoundPath,
      },
    };
    await assert.rejects(() =>
      verifyWeb2PlanForSigning(
        validRev2Plan as unknown as Record<string, unknown>,
        mismatchedLearningAdmission,
        trust,
        handoffDir,
      ),
    );
    await assert.rejects(() =>
      verifyWeb2PlanForSigning(
        {
          ...validRev2Plan,
          enrollment: {
            ...validRev2Plan.enrollment,
            configurationSha256: canonicalDigest({
              ...configRev2,
              learningRecords: attackerLearning,
            }),
          },
        } as unknown as Record<string, unknown>,
        mismatchedLearningAdmission,
        trust,
        handoffDir,
      ),
    );

    // 10. F1 negative: song-only bindingPolicyFile (no privatePractice or
    //     privatePracticeTemplate) refuses rev-2 even when bound.release claims
    //     private-practice bindings and intent.policyDigest matches the song-only policy.
    const { privatePractice: _droppedPp, ...songOnlyPolicyBody } = policyBody;
    const signedSongOnlyPolicy = signRecord(songOnlyPolicyBody, trust, pkcs8);
    const songOnlyPolicyFile = join(work, "song-only-policy.json");
    await writeFile(
      songOnlyPolicyFile,
      canonical(signedSongOnlyPolicy) + "\n",
      { mode: 0o600 },
    );
    const songOnlyPolicyBoundPath = join(work, "song-only-policy-bound.json");
    await writeFile(
      songOnlyPolicyBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        intent: { policyDigest: canonicalDigest(signedSongOnlyPolicy) },
        release: boundObj.release,
        applicationRelease: boundObj.applicationRelease,
      }),
      { mode: 0o600 },
    );
    await assert.rejects(() =>
      verifyWeb2PlanForSigning(
        validRev2Plan as unknown as Record<string, unknown>,
        {
          ...planAdmission,
          registeredPlan: {
            ...planAdmission.registeredPlan!,
            boundRuntimeFile: songOnlyPolicyBoundPath,
            bindingPolicyFile: songOnlyPolicyFile,
          },
        },
        trust,
        handoffDir,
      ),
    );

    // 11. F1 negative: missing bound.intent must be refused even when both
    //     bound.release and bindingPolicyFile are valid.
    const missingIntentBoundPath = join(work, "missing-intent-bound.json");
    await writeFile(
      missingIntentBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        release: boundObj.release,
        applicationRelease: boundObj.applicationRelease,
      }),
      { mode: 0o600 },
    );
    await assert.rejects(() =>
      verifyWeb2PlanForSigning(
        validRev2Plan as unknown as Record<string, unknown>,
        {
          ...planAdmission,
          registeredPlan: {
            ...planAdmission.registeredPlan!,
            boundRuntimeFile: missingIntentBoundPath,
          },
        },
        trust,
        handoffDir,
      ),
    );

    // 12. F1 negative: bound.release with wrong communityId in STUDY_PRIVATE_V5_PROFILE
    //     must be refused.
    const wrongCommunityRelease: FullRelease = {
      ...fullBody,
      graph: {
        ...fullBody.graph,
        applicationBindings: fullBody.graph.applicationBindings.map((b) => {
          if (b.name === "STUDY_PRIVATE_V5_PROFILE" && b.text) {
            const parsed = JSON.parse(b.text) as Record<string, unknown>;
            return {
              ...b,
              text: JSON.stringify({
                ...parsed,
                communityId: "0x" + "a".repeat(64),
              }),
            };
          }
          return b;
        }),
      },
    };
    const wrongCommunityBoundPath = join(work, "wrong-community-bound.json");
    await writeFile(
      wrongCommunityBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        intent: boundObj.intent,
        release: signRecord(wrongCommunityRelease, trust, pkcs8),
        applicationRelease: signRecord(
          web2ApplicationReleaseBody(wrongCommunityRelease),
          trust,
          pkcs8,
        ),
      }),
      { mode: 0o600 },
    );
    await assert.rejects(() =>
      verifyWeb2PlanForSigning(
        validRev2Plan as unknown as Record<string, unknown>,
        {
          ...planAdmission,
          registeredPlan: {
            ...planAdmission.registeredPlan!,
            boundRuntimeFile: wrongCommunityBoundPath,
          },
        },
        trust,
        handoffDir,
      ),
    );

    // Helper to exercise verifyWeb2PlanForSigning through a real key-agent Unix socket.
    let extraAgentSeq = 0;
    const signThroughKeyAgent = async (
      admission: Extract<Web2SigningAdmission, { purpose: "install-plan" }>,
      planBody: unknown,
    ) => {
      const idx = ++extraAgentSeq;
      const subHandoff = join(work, `handoff-extra-${idx}`);
      const subSock = join(agentDir, `agent-extra-${idx}.sock`);
      await mkdir(subHandoff, { recursive: true, mode: 0o700 });
      const subAgent = await startManagedKeyAgent({
        socket: subSock,
        directory: agentDir,
        installationId: hostInstallationId,
        authenticationKey: authKey,
        lease,
        keys: [],
        signingKeyFile,
        trust,
        permittedProfileDigests: new Set(),
        web2Signing: {
          directory: subHandoff,
          admissions: [admission],
        },
        capturedRoots: [],
      });
      const subClient = await createManagedKeyClient({
        socket: subSock,
        installationId: hostInstallationId,
        authenticationKey: authKey,
        lease,
        web2SigningDirectory: subHandoff,
      });
      try {
        return (await subClient.signWeb2Record({
          purpose: "install-plan",
          body: planBody,
          generation: admission.generation,
        })) as SignedRecord<Web2InstallPlan>;
      } finally {
        subClient.dispose();
        await subAgent.close();
      }
    };

    // F1 negative (at real agent socket): static rev-2 policy must refuse BOTH
    // stale rev-1 registered evidence AND rev-1 pre-registration authorization.
    const staleRev1EvidencePlan: Web2InstallPlan = {
      ...validRev2Plan,
      enrollment: {
        ...validRev2Plan.enrollment,
        configurationRevision: 1,
        configurationSha256: canonicalDigest(ctx.configRev1),
      },
    };
    await assert.rejects(
      () =>
        keyClient.signWeb2Record({
          purpose: "install-plan",
          body: staleRev1EvidencePlan,
          generation: 2,
        }),
      /^Error: web2_plan_successor_revision_invalid$/,
    );
    const rev1AuthPlan = {
      ...validRev2Plan,
      draft: ctx.draftInstallFirst,
      enrollment: {
        schema: "pirate.linux-web2-installation-authorization/1" as const,
        enrollmentId: ctx.enrollmentId,
        controller: ctx.configRev1.controller,
        enrollmentSha256: canonicalDigest(ctx.enrollmentRecord),
        expiresAt: String(ctx.enrollmentRecord.expiresAt),
        safeBlock: String(safeBlock.number),
        safeBlockHash: safeBlock.hash.toLowerCase() as Hex,
        observedAt: String(Math.floor(Date.now() / 1000)),
        configurationRevision: 1,
        configurationSha256: canonicalDigest(ctx.configRev1),
      },
    };
    await assert.rejects(
      () =>
        keyClient.signWeb2Record({
          purpose: "install-plan",
          body: rev1AuthPlan,
          generation: 2,
        }),
      /^Error: web2_plan_practice_requires_registration$/,
    );

    // F1 positive preservation (at real agent socket): a policy with
    // privatePracticeTemplate (or song-only) still authorizes rev-1
    // pre-registration authorization and rev-1 registered evidence.
    const { privatePractice: _dropStaticPp, ...baseSongOnlyPolicyBody } =
      policyBody;
    const templatePolicyBody: Web2RuntimeBindingPolicy = {
      ...baseSongOnlyPolicyBody,
      preassignedCommunityKey: ctx.communityKey,
      privatePracticeTemplate: ppPolicy,
    };
    const signedTemplatePolicy = signRecord(templatePolicyBody, trust, pkcs8);
    const templatePolicyFile = join(work, "template-policy.json");
    await writeFile(
      templatePolicyFile,
      canonical(signedTemplatePolicy) + "\n",
      { mode: 0o600 },
    );
    const templateBoundPath = join(work, "template-rev1-bound.json");
    const strippedTemplateRelease: FullRelease = {
      ...fullBody,
      graph: {
        ...fullBody.graph,
        applicationBindings: fullBody.graph.applicationBindings.filter(
          (b) =>
            b.name !== "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON" &&
            b.name !== "STUDY_RUNTIME" &&
            b.name !== "STUDY_PRIVATE_V5_PROFILE" &&
            b.name !== "SPEECH_ADMISSION_CONFIG" &&
            b.name !== "SPEECH_BUDGET" &&
            !b.name.startsWith("KARAOKE_") &&
            !b.name.startsWith("QUOTE_VALID_") &&
            !b.name.startsWith("DANCE_PRIVATE_V2_"),
        ),
        secretBindings: fullBody.graph.secretBindings.filter(
          (s) =>
            s.name !== "KARAOKE_SIGNER_PRIVATE_KEY" &&
            s.name !== "DANCE_PUBLISHER_PRIVATE_KEY",
        ),
        actors: fullBody.graph.actors.filter(
          (a) =>
            a.module !== "operator.mjs" && a.module !== "dance-renderer.mjs",
        ),
      },
    };
    await writeFile(
      templateBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        intent: { policyDigest: canonicalDigest(signedTemplatePolicy) },
        release: signRecord(strippedTemplateRelease, trust, pkcs8),
        applicationRelease: signRecord(
          web2ApplicationReleaseBody(strippedTemplateRelease),
          trust,
          pkcs8,
        ),
      }),
      { mode: 0o600 },
    );
    const templateAdmission: Extract<
      Web2SigningAdmission,
      { purpose: "install-plan" }
    > = {
      ...planAdmission,
      registeredPlan: {
        ...planAdmission.registeredPlan!,
        boundRuntimeFile: templateBoundPath,
        bindingPolicyFile: templatePolicyFile,
      },
    };
    const signedRev1Auth = await signThroughKeyAgent(
      templateAdmission,
      rev1AuthPlan,
    );
    assert.equal(
      canonical(verifyRecord(signedRev1Auth, trust)),
      canonical(rev1AuthPlan),
    );
    const signedRev1Reg = await signThroughKeyAgent(
      templateAdmission,
      staleRev1EvidencePlan,
    );
    assert.equal(
      canonical(verifyRecord(signedRev1Reg, trust)),
      canonical(staleRev1EvidencePlan),
    );

    // 13. F2 negative (at real agent socket): a static learning-only policy that
    //     omits BOTH preassignedCommunityKey AND dance has no offline community pin
    //     and must be refused; pinning preassignedCommunityKey authorizes rev 2
    //     (and still refuses rev 3).
    const { dance: _droppedDance, ...studyOnlyPp } = ppPolicy;
    const unpinnedStudyOnlyPolicy = signRecord(
      { ...policyBody, privatePractice: studyOnlyPp },
      trust,
      pkcs8,
    );
    const unpinnedStudyOnlyPolicyFile = join(
      work,
      "unpinned-study-only-policy.json",
    );
    await writeFile(
      unpinnedStudyOnlyPolicyFile,
      canonical(unpinnedStudyOnlyPolicy) + "\n",
      { mode: 0o600 },
    );
    const unpinnedStudyOnlyBoundPath = join(
      work,
      "unpinned-study-only-bound.json",
    );
    await writeFile(
      unpinnedStudyOnlyBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        intent: { policyDigest: canonicalDigest(unpinnedStudyOnlyPolicy) },
        applicationRelease: boundObj.applicationRelease,
      }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () =>
        signThroughKeyAgent(
          {
            ...planAdmission,
            registeredPlan: {
              ...planAdmission.registeredPlan!,
              boundRuntimeFile: unpinnedStudyOnlyBoundPath,
              bindingPolicyFile: unpinnedStudyOnlyPolicyFile,
            },
          },
          validRev2Plan,
        ),
      /^Error: web2_plan_community_not_pinned$/,
    );

    const signedStudyOnlyPolicy = signRecord(
      {
        ...policyBody,
        preassignedCommunityKey: ctx.communityKey,
        privatePractice: studyOnlyPp,
      },
      trust,
      pkcs8,
    );
    const studyOnlyPolicyFile = join(work, "study-only-policy.json");
    await writeFile(
      studyOnlyPolicyFile,
      canonical(signedStudyOnlyPolicy) + "\n",
      { mode: 0o600 },
    );
    const studyOnlyBoundPath = join(work, "study-only-bound.json");
    await writeFile(
      studyOnlyBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        intent: { policyDigest: canonicalDigest(signedStudyOnlyPolicy) },
        applicationRelease: boundObj.applicationRelease,
      }),
      { mode: 0o600 },
    );
    const studyOnlyAdmission: Extract<
      Web2SigningAdmission,
      { purpose: "install-plan" }
    > = {
      ...planAdmission,
      registeredPlan: {
        ...planAdmission.registeredPlan!,
        boundRuntimeFile: studyOnlyBoundPath,
        bindingPolicyFile: studyOnlyPolicyFile,
      },
    };
    const signedStudyOnlyRev2 = await signThroughKeyAgent(
      studyOnlyAdmission,
      validRev2Plan,
    );
    assert.equal(
      canonical(verifyRecord(signedStudyOnlyRev2, trust)),
      canonical(validRev2Plan),
    );
    await assert.rejects(
      () =>
        signThroughKeyAgent(studyOnlyAdmission, {
          ...validRev2Plan,
          enrollment: {
            ...validRev2Plan.enrollment,
            configurationRevision: 3,
            configurationSha256: canonicalDigest({
              ...configRev2,
              configurationRevision: 3,
            }),
          },
        }),
      /^Error: web2_plan_successor_revision_changed$/,
    );

    // 14. F2 negative (at real agent socket): policy origin differing from draft
    //     origin must be refused.
    const wrongOriginPolicy = signRecord(
      { ...policyBody, origin: "https://other-origin.web2.example" },
      trust,
      pkcs8,
    );
    const wrongOriginPolicyFile = join(work, "wrong-origin-policy.json");
    await writeFile(
      wrongOriginPolicyFile,
      canonical(wrongOriginPolicy) + "\n",
      { mode: 0o600 },
    );
    const wrongOriginBoundPath = join(work, "wrong-origin-bound.json");
    await writeFile(
      wrongOriginBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        intent: { policyDigest: canonicalDigest(wrongOriginPolicy) },
        release: boundObj.release,
        applicationRelease: boundObj.applicationRelease,
      }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () =>
        signThroughKeyAgent(
          {
            ...planAdmission,
            registeredPlan: {
              ...planAdmission.registeredPlan!,
              boundRuntimeFile: wrongOriginBoundPath,
              bindingPolicyFile: wrongOriginPolicyFile,
            },
          },
          validRev2Plan,
        ),
      /^Error: web2_plan_policy_changed$/,
    );

    // 15. F12 negative (at real agent socket): validly signed bound.release with
    //     identical communityId, learningContract, and configurationRevision but
    //     a different Dance verifier or Dance policy must be refused.
    const wrongDanceVerifierRelease: FullRelease = {
      ...fullBody,
      graph: {
        ...fullBody.graph,
        applicationBindings: fullBody.graph.applicationBindings.map((b) => {
          if (b.name === "DANCE_PRIVATE_V2_SOURCE_JSON" && b.text) {
            const parsed = JSON.parse(b.text) as {
              domain: Record<string, unknown>;
              [k: string]: unknown;
            };
            return {
              ...b,
              text: JSON.stringify({
                ...parsed,
                domain: {
                  ...parsed.domain,
                  verifier: "0x000000000000000000000000000000000000d00d",
                },
              }),
            };
          }
          return b;
        }),
      },
    };
    const wrongDanceVerifierBoundPath = join(
      work,
      "wrong-dance-verifier-bound.json",
    );
    await writeFile(
      wrongDanceVerifierBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        intent: boundObj.intent,
        release: signRecord(wrongDanceVerifierRelease, trust, pkcs8),
        applicationRelease: signRecord(
          web2ApplicationReleaseBody(wrongDanceVerifierRelease),
          trust,
          pkcs8,
        ),
      }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () =>
        signThroughKeyAgent(
          {
            ...planAdmission,
            registeredPlan: {
              ...planAdmission.registeredPlan!,
              boundRuntimeFile: wrongDanceVerifierBoundPath,
            },
          },
          validRev2Plan,
        ),
      /^Error: web2_plan_practice_binding_changed$/,
    );

    const wrongDancePolicyRelease: FullRelease = {
      ...fullBody,
      graph: {
        ...fullBody.graph,
        applicationBindings: fullBody.graph.applicationBindings.map((b) => {
          if (b.name === "DANCE_PRIVATE_V2_POLICY_JSON" && b.text) {
            const parsed = JSON.parse(b.text) as Record<string, unknown>;
            return {
              ...b,
              text: JSON.stringify({
                ...parsed,
                epoch: Number(parsed.epoch ?? 1) + 1,
              }),
            };
          }
          return b;
        }),
      },
    };
    const wrongDancePolicyBoundPath = join(
      work,
      "wrong-dance-policy-bound.json",
    );
    await writeFile(
      wrongDancePolicyBoundPath,
      JSON.stringify({
        schema: "pirate.web2-bound-runtime/1",
        intent: boundObj.intent,
        release: signRecord(wrongDancePolicyRelease, trust, pkcs8),
        applicationRelease: signRecord(
          web2ApplicationReleaseBody(wrongDancePolicyRelease),
          trust,
          pkcs8,
        ),
      }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () =>
        signThroughKeyAgent(
          {
            ...planAdmission,
            registeredPlan: {
              ...planAdmission.registeredPlan!,
              boundRuntimeFile: wrongDancePolicyBoundPath,
            },
          },
          validRev2Plan,
        ),
      /^Error: web2_plan_practice_binding_changed$/,
    );
  },
);

test(
  "Branch B end-to-end cutover: expired gen-1 policy and grant, real D1 window rotation, real managed Worker /health, real key agent, gen-2 Approval 3 + Approval 2, cold restart, gate (b) verification, zero new registration or activation sends",
  { timeout: 240_000 },
  async (t) => {
    const baseTmp = await releaseSafeTempRoot();
    const work = await mkdtemp(join(baseTmp, "web2-branch-b-e2e-"));
    t.after(async () => {
      await restoreWritable(work);
      await rm(work, { recursive: true, force: true });
    });

    const ipfs = await createHttpIpfsGateway();
    t.after(() => ipfs.close());
    const anvil = await startAnvil();
    t.after(() => anvil.close());

    const origin = "https://branch-b.web2.example";
    const managedOrigin = "https://publishing.web2.example";
    const ctx = await deployChainAndCommunity(anvil, ipfs, {
      origin,
      name: "Branch B Community",
      managedOrigin,
    });
    const { trust, pkcs8 } = makeEd25519Issuer();
    const managedIssuer = makeEd25519Issuer();
    const bootstrap = await createMinimalBootstrap(work, trust, pkcs8);

    const stateBase = join(work, "state");
    const runtimeBase = join(work, "runtime");
    const bindGen1Dir = join(stateBase, "bind-gen1");
    const bindGen2Dir = join(stateBase, "bind-gen2");
    const admissionGen1Dir = join(stateBase, "admission-gen1");
    const admissionGen2Dir = join(stateBase, "admission-gen2");
    const wizardDir = join(work, "wizard");
    const agentDir = join(work, "key-agent");
    const handoffDir = join(work, "key-handoff");
    const leaseDir = join(work, "lease");
    const dockerConfig = join(work, "docker-cfg");
    const dockerResources = join(work, "docker-res");
    const dockerOut = join(work, "docker-out");
    const maintDir = join(work, "maint");
    const ingressDataDir = join(work, "ingress-data");
    const certsDir = join(work, "certs");
    const distDir = join(work, "wizard-dist");
    for (const d of [
      stateBase,
      runtimeBase,
      bindGen1Dir,
      bindGen2Dir,
      admissionGen1Dir,
      admissionGen2Dir,
      wizardDir,
      agentDir,
      handoffDir,
      leaseDir,
      dockerConfig,
      dockerResources,
      dockerOut,
      maintDir,
      ingressDataDir,
      join(ingressDataDir, "pki/authorities/local"),
      certsDir,
      distDir,
      join(stateBase, "db"),
      join(stateBase, "obj"),
      join(stateBase, "jobs"),
      join(stateBase, "sched"),
      join(stateBase, "ready"),
      join(stateBase, "operator"),
      join(stateBase, "dance-renderer"),
    ]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
    }
    await writeFile(join(distDir, "index.html"), "<!doctype html>\n");

    const hostInstallationId = "branch-b-host-1";
    const daemonId = "branch-b-daemon-1";
    const networkId = "4".repeat(64);
    // They stay vacant until the install, which refuses a port that anybody
    // listens on. A test beside this one must not get them meanwhile.
    const leasedPorts = await leaseDistinctLoopbackPortTriplet();
    t.after(() => leasedPorts.release());
    const [upstreamPort, httpPort, httpsPort] = leasedPorts.ports;

    let startUpstream!: () => Promise<void>;
    let stopUpstream!: () => Promise<void>;
    const dockerHookSrv = createHttpServer((req, res) => {
      const done =
        req.url === "/start"
          ? startUpstream()
          : req.url === "/stop"
            ? stopUpstream()
            : Promise.resolve();
      void done.then(
        () => res.writeHead(200).end("ok"),
        (e) => res.writeHead(500).end(String(e)),
      );
    });
    await new Promise<void>((resolve) =>
      dockerHookSrv.listen(0, "127.0.0.1", resolve),
    );
    t.after(() => {
      dockerHookSrv.closeAllConnections();
      return new Promise<void>((r) => dockerHookSrv.close(() => r()));
    });
    const hookAddr = dockerHookSrv.address();
    assert(hookAddr && typeof hookAddr === "object");
    const dockerHookUrl = `http://127.0.0.1:${hookAddr.port}`;

    const upstreamCert = await makeSelfSignedCert(certsDir, "upstream", "upstream.test");
    const ingressCert = await makeSelfSignedCert(certsDir, "ingress", "branch-b.web2.example");
    await writeFile(
      join(ingressDataDir, "pki/authorities/local/root.crt"),
      ingressCert.cert,
      { mode: 0o600 },
    );

    const fakeCaddy = await createFakeCaddy(work, {
      ingressKeyPath: ingressCert.keyPath,
      ingressCertPath: ingressCert.certPath,
      httpsPort,
      upstreamPort,
      upstreamCaPath: upstreamCert.certPath,
      expectedHost: "branch-b.web2.example",
    });

    const dockerSock = join(runtimeBase, "docker.sock");
    const sockSrv = createNetServer();
    await new Promise<void>((resolve) => sockSrv.listen(dockerSock, resolve));
    t.after(() => new Promise<void>((r) => sockSrv.close(() => r())));
    const dockerSockReal = await realpath(dockerSock);

    const mounts = [
      { source: stateBase, target: stateBase, readOnly: false },
      { source: runtimeBase, target: runtimeBase, readOnly: false },
    ];
    const fakeDocker = await createFakeDocker(work, {
      installationId: hostInstallationId,
      daemonId,
      networkId,
      containerName: "branch-b-app",
      imageId: bootstrap.body.imageId,
      mounts,
      argv: [
        join(bootstrap.body.root, "toolchain/node"),
        join(bootstrap.body.root, "full-launch.mjs"),
        join(bindGen2Dir, "web2-launch.json"),
      ],
      user: "1000:1000",
      hookUrl: dockerHookUrl,
    });

    const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
    const hostFingerprint = canonicalDigest({
      machineId,
      daemonId,
      installationId: hostInstallationId,
      stateRoot: stateBase,
    });
    const durableScope = "e".repeat(64);
    const ppPolicy = ctx.makePrivatePracticePolicy(stateBase);

    // --- Real Miniflare SQLite D1 + REAL services/managed-publishing-worker.ts (NO stubbed /health!) ---
    const mf = new Miniflare({
      d1Databases: { DB: "branch-b-managed-db" },
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } };",
    });
    t.after(() => mf.dispose());
    const managedDb = await mf.getD1Database("DB");

    const managedServiceProfileHash = hashText("branch-b-managed-profile");
    const journalEpoch = hashText("branch-b-journal-epoch");
    const journalRestoreAnchor = hashText("branch-b-restore-anchor");
    const managedCredentialSecret = "branchB_managed_credential_secret_0123456789ABCDEF";
    const managedCredentialSha256 = hashText(managedCredentialSecret);
    const nowSec = Math.floor(Date.now() / 1000);

    const grantScope = {
      schema: "pirate.web2-owner-grant-scope/1" as const,
      enrollmentId: ctx.enrollmentId,
      installationId: ctx.installationId,
      hostInstallationId,
      deploymentDigest: hashJson(ctx.deployment),
      communityId: ctx.communityId,
      origin,
      controller: ctx.configRev1.controller,
      ownerWallet: ctx.configRev1.controller,
      policy: ctx.configRev1.policies.admission,
      chainId: CHAIN_ID,
      postsContract: ctx.posts,
      publisher: ctx.configRev1.publisher,
    };
    const custodyBase = {
      keyReference: "community-publisher",
      generation: 1,
      installationId: hostInstallationId,
      publisher: ctx.configRev1.publisher,
    };
    const custodyBinding = {
      ...custodyBase,
      custodyBindingDigest: hashJson(custodyBase),
    };

    const makeGrant = (validFrom: number, expiresAt: number): OwnerBudgetGrant => {
      const base = {
        schema: "pirate.owner-publishing-grant/1" as const,
        communityId: ctx.communityId,
        communityOrigin: origin,
        ownerWallet: ctx.configRev1.controller,
        policy: ctx.configRev1.policies.admission,
        destination: {
          chainId: CHAIN_ID,
          postsContract: ctx.posts,
          publisher: ctx.configRev1.publisher,
        },
        validFrom,
        expiresAt,
        limits: {
          songs: 10,
          pinAdds: 50,
          pinBytes: "100000000",
          recognitionRequests: 50,
          postFeeWei: "100000000000000000",
        },
      };
      return validateOwnerGrant({ ...base, sha256: hashJson(base) });
    };
    const managedPkgDeps = await ownedManagedPackageDependencies();
    const makeManagedRegistration = (
      grant: OwnerBudgetGrant,
      admissionReference: string,
    ): ManagedPublishingRegistration => ({
      schema: "pirate.managed-publishing-registration/1",
      issuerKeyId: managedIssuer.trust.keyId,
      admissionReference,
      serviceOrigin: managedOrigin,
      scope: grantScope,
      grant,
      deployment: ctx.deployment,
      configurationSha256: hashJson(ctx.configRev1),
      registrationOriginal: {
        plan: planDocument(ctx.regPlan),
        transactionHash: ctx.regTxHash,
        rawTransaction: ctx.rawRegTx,
      },
      custody: custodyBinding,
      credential: {
        keyReference: "managed-credential",
        generation: 1,
        sha256: managedCredentialSha256,
      },
      moderation: { budgetPeriod: "2026-12", requestCap: 100 },
    });
    const seedReg = signRecord(
      makeManagedRegistration(
        makeGrant(nowSec - 600, nowSec + 60),
        hashText("branch-b-window-1-seed"),
      ),
      managedIssuer.trust,
      managedIssuer.pkcs8,
    );

    let activeRegistrations: SignedRecord<ManagedPublishingRegistration>[] = [
      seedReg,
    ];
    let managedPrivatePracticeTargets: Record<Hex, Address> | undefined =
      undefined;
    const currentManagedConfig = (): ManagedPublishingConfiguration => ({
      schema: "pirate.managed-publishing-service/1",
      origin: managedOrigin,
      journal: {
        epoch: journalEpoch,
        restoreAnchorSha256: journalRestoreAnchor,
      },
      registrations: activeRegistrations,
      disabledAdmissionReferences: [],
      ...(managedPrivatePracticeTargets
        ? { privatePracticeTargets: managedPrivatePracticeTargets }
        : {}),
    });
    const managedEnv = () => ({
      DB: managedDb,
      MANAGED_PUBLISHING_PROFILE: "managed-web2",
      MANAGED_PUBLISHING_CONFIGURATION_JSON: canonical(currentManagedConfig()),
      SERVICE_CONFIGURATION_TRUST_JSON: canonical(managedIssuer.trust),
      SERVICE_PROFILE_HASH: managedServiceProfileHash,
      MODERATION_SIGNER_PRIVATE_KEY: moderatorKey,
    });
    let managedHealthHits = 0;
    const callManagedWorker = (request: Request) => {
      if (new URL(request.url).pathname === "/health") managedHealthHits++;
      return managedPublishingWorker.fetch(request as never, managedEnv() as never);
    };

    const buildBranchBManagedPackage = async (label: string) => {
      const recognitionCfg: SharedRecognitionConfiguration = {
        schema: "pirate.shared-recognition-service/1",
        profile: ctx.configRev1.policies.recognition,
        binding: ctx.recognitionBinding,
        journal: {
          epoch: journalEpoch,
          restoreAnchorSha256: journalRestoreAnchor,
        },
        quotas: { service: 16, community: 8 },
        communities: activeRegistrations,
      };
      const built = await managedWeb2ServicesPackage(
        {
          prefix: "pirate-branch-b-managed",
          planId: hashText(`branch-b-managed-package:${label}`),
          publishing: currentManagedConfig(),
          recognition: signRecord(
            recognitionCfg,
            managedIssuer.trust,
            managedIssuer.pkcs8,
          ),
          trust: managedIssuer.trust,
          admissionMigrationName: LAUNCH1_ADMISSION_MIGRATION_NAME,
          admissionWindowRotationMigrationName:
            LAUNCH1_WINDOW_ROTATION_MIGRATION_NAME,
          recognitionMigrationName: LAUNCH1_RECOGNITION_MIGRATION_NAME,
        },
        managedPkgDeps,
      );
      const cwd = await writeManagedWeb2ServicesPackage(
        join(work, `managed-pkg-${label}`),
        built,
      );
      return join(cwd, "migrations");
    };

    // Seed Window 1 managed D1 with exact launch1 0001..0005 history taken from
    // the package output and applied through Alchemy's real migration engine.
    const window1PkgMigrationsDir = await buildBranchBManagedPackage("window1");
    const seededLaunch1 = await applyLaunch1BaseMigrationsThroughAlchemy(
      managedDb,
      window1PkgMigrationsDir,
    );
    assert.equal(
      seededLaunch1.hashes[LAUNCH1_ADMISSION_MIGRATION_NAME],
      LAUNCH1_ADMISSION_0005_SHA256,
    );

    // Mint Window 1 grant after the Launch-1 Alchemy migrations finish. A 15 s
    // live window gives ample margin over the local Window 1 calls while
    // reclaiming ~45 s of idle sleep at the real wall-clock expiry wait below.
    const grant1NowSec = Math.floor(Date.now() / 1000);
    const grant1ExpiresAt = grant1NowSec + 15;
    const grant1 = makeGrant(grant1NowSec - 600, grant1ExpiresAt);
    const reg1Body = makeManagedRegistration(
      grant1,
      hashText("branch-b-window-1-admission"),
    );
    const signedReg1 = signRecord(
      reg1Body,
      managedIssuer.trust,
      managedIssuer.pkcs8,
    );
    activeRegistrations = [signedReg1];

    // Provision Window 1 while live and attach it via the REAL managed Worker /v1/managed-publishing/prepare + attach!
    await provisionManagedPublishingInputs(
      managedDb,
      currentManagedConfig(),
      managedIssuer.trust,
      Math.floor(Date.now() / 1000),
    );
    const authReg1 = authenticatedManagedRegistration(
      signedReg1,
      managedIssuer.trust,
    );
    const sel1 = selectionFor(authReg1);
    const managedHeaders1 = {
      "content-type": "application/json",
      authorization: "Bearer " + managedCredentialSecret,
      "x-pirate-installation": hostInstallationId,
      "x-pirate-admission": reg1Body.admissionReference,
    };
    const prep1Res = await callManagedWorker(
      new Request(`${managedOrigin}/v1/managed-publishing/prepare`, {
        method: "POST",
        headers: managedHeaders1,
        body: canonical({ scope: grantScope }),
      }),
    );
    assert.equal(prep1Res.status, 200);
    const attach1Res = await callManagedWorker(
      new Request(`${managedOrigin}/v1/managed-publishing/attach`, {
        method: "POST",
        headers: managedHeaders1,
        body: canonical({ selectionDigest: sel1.selectionDigest }),
      }),
    );
    assert.equal(attach1Res.status, 200);

    // --- Execute real Approval 4 on chain (confirm rev 2 + 10-year DanceVerdictsV2.configureOwner) ---
    const actSetupGen1 = await createWeb2ActivationSetup(wizardDir, {
      activation: {
        template: ppPolicy,
        chain: ctx.chain,
        activate: async () => {
          throw new Error("gen1_reconcile_failed_before_cutover");
        },
      },
      pinConfiguration: async (pin) => {
        ipfs.put(pin.uri, pin.bytes);
      },
      now: () => Math.floor(Date.now() / 1000),
    });
    await actSetupGen1.act("activation-prepare", {}, ctx.draftRegistered);
    const preparedAct = actSetupGen1.snapshot()!;
    const approval4TxHash = await ctx.controllerWallet.sendTransaction({
      to: preparedAct.batch!.calls[0].address,
      data: preparedAct.batch!.calls[0].data,
      value: 0n,
    });
    const approval4Receipt = await ctx.client.waitForTransactionReceipt({
      hash: approval4TxHash,
    });
    assert.equal(approval4Receipt.status, "success");
    const danceOwnerTxHash = await ctx.controllerWallet.sendTransaction({
      to: preparedAct.batch!.calls[1].address,
      data: preparedAct.batch!.calls[1].data,
      value: 0n,
    });
    assert.equal(
      (await ctx.client.waitForTransactionReceipt({ hash: danceOwnerTxHash }))
        .status,
      "success",
    );
    await anvil.mineSync(3);

    await assert.rejects(
      () =>
        actSetupGen1.act(
          "activation-confirm",
          {
            transactionHash: approval4TxHash.toLowerCase(),
            requestDigest: preparedAct.requestDigest,
          },
          ctx.draftRegistered,
        ),
      /gen1_reconcile_failed_before_cutover/,
    );
    const retainedSidecar = JSON.parse(
      await readFile(join(wizardDir, "web2-activation-sidecar.json"), "utf8"),
    ) as {
      transactionHash: Hex;
      configurationSha256: Hex;
      configurationUri: string;
      learningRecords: Address;
      danceVerdicts: Address;
      validFromSeconds: number;
      expiresAtSeconds: number;
    };
    assert.equal(retainedSidecar.transactionHash, approval4TxHash.toLowerCase());

    // BEFORE rev-2 target pin: real managed /health MUST return 409 managed_canonical_scope_changed!
    const prePinHealth = await callManagedWorker(
      new Request(`${managedOrigin}/health`, {
        headers: {
          "x-pirate-community": ctx.communityId,
          "x-pirate-owner-grant": ownerGrantDigest(grant1),
          "x-pirate-pin-custody": "community",
        },
      }),
    );
    assert.equal(prePinHealth.status, 409);
    assert.equal(
      ((await prePinHealth.json()) as { error: string }).error,
      "managed_canonical_scope_changed",
    );

    // --- Build EXPIRED gen-1 policy (retired-gen1-policy.json) and gen-1 Wizard journal ---
    const nowMs = Date.now();
    const makeBasePolicy = (
      generation: number,
      bindDir: string,
      admissionDir: string,
      issuedAt: number,
      expiresAt: number,
      extra: Partial<Web2RuntimeBindingPolicy>,
    ): Web2RuntimeBindingPolicy => ({
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: bootstrap.body.artifactDigest,
      bootstrapSourceDigest: bootstrap.body.sourceDigest,
      installationId: hostInstallationId,
      generation,
      issuedAt,
      expiresAt,
      origin,
      hostFingerprint,
      publisherCustody: {
        keyReference: "community-publisher",
        generation: 1,
        publisher: ctx.configRev1.publisher,
      },
      preassignedCommunityKey: ctx.communityKey,
      graph: {
        installationId: hostInstallationId,
        durableScope,
        releaseRoot: bootstrap.body.root,
        schemaPath: join(bootstrap.body.root, "workerd.capnp"),
        stateRoots: {
          configuration: bindDir,
          database: join(stateBase, "db"),
          objects: join(stateBase, "obj"),
          jobs: join(stateBase, "jobs"),
          scheduler: join(stateBase, "sched"),
          readiness: join(stateBase, "ready"),
        },
        socket: join(runtimeBase, "control.sock"),
        applicationBindings: [
          {
            name: "APPLICATION_PROFILE_HASH",
            text: hashText("branch-b-app-profile/1"),
          },
          {
            name: "MANAGED_PROFILE_HASH",
            text: managedServiceProfileHash,
          },
          {
            name: "RECOGNITION_PROFILE_JSON",
            text: JSON.stringify(ctx.configRev1.policies.recognition),
          },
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
        allowedOrigins: [origin],
        secretBindings: [],
        listenAddress: `127.0.0.1:${upstreamPort}`,
        tls: {
          keyFile: upstreamCert.keyPath,
          certificateFile: upstreamCert.certPath,
        },
        migrationPlanFile: join(bootstrap.body.root, "migration-plan.json"),
        probePlanFile: join(stateBase, "probe.json"),
        readbackKeyFile: join(stateBase, "readback.key"),
      },
      target: {
        installationId: hostInstallationId,
        daemonId,
        docker: fakeDocker.docker,
        dockerSha256: fakeDocker.dockerSha256,
        socket: dockerSockReal,
        dockerConfig,
        stateRoot: stateBase,
        resourceDirectory: dockerResources,
        outputDirectory: dockerOut,
        cwd: work,
        environment: { HOME: process.env.HOME, PATH: "/usr/bin:/bin", TZ: "UTC" },
        maintenanceDirectory: maintDir,
        allowedReadOnlyRoots: [bootstrap.body.root],
        allowedWritableRoots: [stateBase, runtimeBase],
        hostWriters: [],
        containers: [
          {
            key: "application",
            name: "branch-b-app",
            imageId: bootstrap.body.imageId,
            configurationDigest: fakeDocker.configurationDigest,
            ingress: true,
            user: "1000:1000",
            roles: ["application"],
            network: networkId,
            argv: [
              join(bootstrap.body.root, "toolchain/node"),
              join(bootstrap.body.root, "full-launch.mjs"),
              join(bindGen2Dir, "web2-launch.json"),
            ],
            ports: [
              { ip: "127.0.0.1", host: upstreamPort, container: upstreamPort },
            ],
            mounts,
          },
        ],
      },
      ingress: {
        schema: "pirate.linux-public-ingress/1",
        origin,
        upstream: `https://127.0.0.1:${upstreamPort}`,
        upstreamServerName: "upstream.test",
        upstreamCaFile: upstreamCert.certPath,
        upstreamCaSha256: sha256Hex(upstreamCert.cert),
        executable: fakeCaddy.executable,
        executableSha256: fakeCaddy.executableSha256,
        configurationFile: join(stateBase, "Caddyfile"),
        dataDirectory: ingressDataDir,
        httpPort,
        httpsPort,
        tls: { kind: "local-fixture-ca" },
      },
      currentAdmissionFile: join(admissionDir, "web2-host-admission.json"),
      bindingDirectory: bindDir,
      nativeRuntimeDirectory: runtimeBase,
      ...extra,
    });

    const gen1Policy = makeBasePolicy(
      1,
      bindGen1Dir,
      admissionGen1Dir,
      nowMs - 600_000,
      nowMs - 60_000, // EXPIRED gen-1 binding policy!
      { privatePracticeTemplate: ppPolicy },
    );
    const signedGen1Policy = signRecord(gen1Policy, trust, pkcs8);
    const retiredGen1PolicyFile = join(work, "retired-gen1-policy.json");
    await writeFile(retiredGen1PolicyFile, canonical(signedGen1Policy) + "\n", {
      mode: 0o600,
    });

    // Verify expired gen-1 binding policy refuses control actions.
    const selfIdentity = await processIdentity(process.pid);
    assert(selfIdentity);
    const expiredLeaseDir = join(leaseDir, "expired");
    await mkdir(expiredLeaseDir, { recursive: true, mode: 0o700 });
    const expiredLease = await acquireOperation(
      expiredLeaseDir,
      "gen1-expired-check",
      hostInstallationId,
      { kind: "expired-check" },
      selfIdentity.pidNamespace,
    );
    const expiredBinder = await createWeb2RuntimeBinder(
      {
        bootstrap: bootstrap.signed,
        trust,
        policy: signedGen1Policy,
        lease: expiredLease,
        chain: ctx.chain,
        now: Date.now,
        signRelease: async (body) => signRecord(body, trust, pkcs8),
        signApplicationRelease: async (body) => signRecord(body, trust, pkcs8),
        signAdmission: async (body) => signRecord(body, trust, pkcs8),
        signProfile: async (body) => signRecord(body, trust, pkcs8),
      },
      wizardDir,
    );
    await assert.rejects(
      () => expiredBinder.bind(ctx.draftRegistered),
      /web2_binding_policy_expired/,
    );

    // Persist gen-1 Wizard original journal + initialized marker.
    const gen1TargetDigest = web2TargetDigest(
      gen1Policy.target,
      gen1Policy.ingress,
      gen1Policy.nativeRuntimeDirectory,
    );
    const planId = "web2-" + ctx.enrollmentId.slice(2);
    const gen1Plan: Web2InstallPlan = {
      schema: "pirate.linux-web2-install-plan/1",
      planId,
      installationId: hostInstallationId,
      durableScope,
      generation: 1,
      draft: ctx.draftInstallFirst,
      releaseArtifactDigest: bootstrap.body.artifactDigest,
      releaseSourceDigest: bootstrap.body.sourceDigest,
      targetDigest: gen1TargetDigest,
      hostFingerprint,
      enrollment: {
        schema: "pirate.linux-web2-installation-authorization/1",
        enrollmentId: ctx.enrollmentId,
        controller: ctx.configRev1.controller,
        enrollmentSha256: canonicalDigest(ctx.enrollmentRecord),
        expiresAt: String(ctx.enrollmentRecord.expiresAt),
        safeBlock: String(ctx.regReceipt.blockNumber),
        safeBlockHash: ctx.regReceipt.blockHash.toLowerCase() as Hex,
        observedAt: String(nowSec - 300),
        configurationRevision: 1,
        configurationSha256: canonicalDigest(ctx.configRev1),
      },
      registrationAuthority: {
        registrar: registrarAccount.address.toLowerCase() as Address,
        registrarRevision: "1",
        maxSafeBlockAgeSeconds: "600",
      },
    };
    const gen1Binding = {
      generation: 1,
      planId,
      durableScope,
      releaseArtifactDigest: bootstrap.body.artifactDigest as Hex,
      releaseSourceDigest: bootstrap.body.sourceDigest as Hex,
      targetDigest: gen1TargetDigest,
      hostFingerprint,
    };
    const gen1UnsignedCommitment = unsignedInstallationPlanCommitment({
      enrollmentId: ctx.enrollmentId,
      communityId: ctx.communityId,
      installationId: ctx.installationId,
      ...gen1Binding,
    });
    const gen1CommitmentSig = await controllerAccount.signTypedData(
      installationPlanCommitmentTypedData(
        parseWeb2ProfileDocument(ctx.directoryProfile),
        gen1UnsignedCommitment,
      ) as Parameters<typeof controllerAccount.signTypedData>[0],
    );
    const gen1Commitment = parseInstallationPlanCommitment({
      schema: "pirate.web2-installation-plan-commitment/1",
      ...gen1UnsignedCommitment,
      controllerSignature: gen1CommitmentSig,
    });

    await writeFile(
      join(wizardDir, "web2-wizard-initialized.json"),
      JSON.stringify({
        schema: "pirate.web2-wizard-initialized/1",
        policyHash: policyHash(ctx.hostedPolicy),
      }) + "\n",
      { mode: 0o600 },
    );
    await writeFile(
      join(wizardDir, "web2-wizard-original.json"),
      JSON.stringify({
        schema: "pirate.web2-wizard-original/1",
        policyHash: policyHash(ctx.hostedPolicy),
        revision: 10,
        phase: "running",
        pending: null,
        request: {
          name: ctx.draftRegistered.name,
          origin,
          controller: ctx.configRev1.controller,
          publisher: ctx.configRev1.publisher,
        },
        plan: planDocument(ctx.regPlan),
        deployment: ctx.deployment,
        prepared: ctx.preparedEnrollment,
        controllerSignature: ctx.controllerSignature,
        recipientProofs: null,
        enrollment: ctx.draftRegistered.enrollment,
        rejectedAuthorizations: [],
        installDraft: ctx.draftInstallFirst,
        installPlan: {
          planId,
          planDigest: canonicalDigest(gen1Plan),
          installationId: hostInstallationId,
          binding: gen1Binding,
          summary: {
            name: ctx.draftInstallFirst.name,
            origin,
            communityId: ctx.communityId,
            controller: ctx.configRev1.controller,
            publisher: ctx.configRev1.publisher,
            registrationTransaction: null,
            verifiedListing: false,
            namesEnabled: false,
            learningEnabled: false,
            danceEnabled: false,
          },
        },
        installationCommitment: gen1Commitment,
        observation: {
          planId,
          planDigest: canonicalDigest(gen1Plan),
          installationId: hostInstallationId,
          state: "running",
        },
        installationReselection: null,
      }),
      { mode: 0o600 },
    );

    // Wait until real wall-clock crosses grant1.expiresAt so Window 1 is genuinely expired!
    const waitMs = (grant1ExpiresAt + 1) * 1000 - Date.now();
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    const postExpiryNowSec = Math.floor(Date.now() / 1000);
    assert(postExpiryNowSec >= grant1.expiresAt);

    // --- Branch B Step 1: Migrate real managed D1 in-place via Alchemy using the
    //     Window-2 managed package's own migrations directory, rotate to Window 2, pin rev-2 target ---
    const grant2 = makeGrant(grant1.expiresAt, postExpiryNowSec + 3600); // Strictly non-overlapping: grant1.expiresAt <= grant2.validFrom!
    const reg2Body: ManagedPublishingRegistration = {
      ...reg1Body,
      grant: grant2,
      admissionReference: hashText("branch-b-window-2-admission"),
    };
    const signedReg2 = signRecord(
      reg2Body,
      managedIssuer.trust,
      managedIssuer.pkcs8,
    );
    activeRegistrations = [signedReg2];
    managedPrivatePracticeTargets = {
      [ctx.communityId]: ctx.learningResults,
    };
    const window2PkgMigrationsDir = await buildBranchBManagedPackage("window2");
    const upgradedManagedDb = await runAlchemyD1Migrations(
      managedDb,
      window2PkgMigrationsDir,
    );
    assert.equal(
      upgradedManagedDb.hashes[LAUNCH1_ADMISSION_MIGRATION_NAME],
      LAUNCH1_ADMISSION_0005_SHA256,
    );
    const fkAfterUpgrade = await managedDb
      .prepare("PRAGMA foreign_keys")
      .first<{ foreign_keys: number }>();
    assert.equal(fkAfterUpgrade?.foreign_keys, 1);
    assert.deepEqual(
      (await managedDb.prepare("PRAGMA foreign_key_check").all()).results,
      [],
    );
    await provisionManagedPublishingInputs(
      managedDb,
      currentManagedConfig(),
      managedIssuer.trust,
      postExpiryNowSec,
    );

    const installedManagedBody: InstalledWeb2ManagedServiceInputs = {
      schema: "pirate.linux-web2-managed-service-inputs/1",
      installationId: hostInstallationId,
      serviceTrust: managedIssuer.trust,
      registration: signedReg2,
      publisherPolicy: policyDocument(ctx.hostedPolicy),
      managedProfileHash: managedServiceProfileHash,
      managedProfileGeneration: 2,
    };
    const installedManagedRecord = signRecord(installedManagedBody, trust, pkcs8);

    // --- Local HTTPS upstream server running REAL communityFetch (services/community-application.ts)
    //     composed with the signed generation-2 FullRelease bindings + communityRuntime fixture
    //     + REAL managedPublishingWorker /health (NO stubbed /api/capabilities!) ---
    const appRuntime = await communityRuntime({ v4: true });
    t.after(() => appRuntime.dispose());
    for (const migration of [
      "0011_manual_rewards.sql",
      "0012_owner_budget_windows.sql",
      "0015_community_media.sql",
      "0016_dance.sql",
      "0017_dance_canonical_controls.sql",
      "0022_dance_private_practice.sql",
      "0023_dance_private_verdict_release.sql",
    ]) {
      await applySqlFile(
        appRuntime.db,
        join("apps/community-wizard/infra/migrations", migration),
      );
    }
    const speechBudget = speechRepairFixture({
      communityId: ctx.communityId,
      ...ppPolicy.learning!.speechAdmission,
    });
    t.after(() => speechBudget.close());
    const buildGen2CommunityEnv = async (): Promise<CommunityEnv> => {
      const bound = await readPrivateJSON<{
        schema: string;
        release: SignedRecord<FullRelease>;
      }>(join(bindGen2Dir, "web2-bound-runtime.json"));
      const fullRelease = verifyRecord(bound.release, trust);
      assert(
        fullRelease.graph.directoryRuntimeBinding,
        "gen-2 bound runtime must include directoryRuntimeBinding",
      );
      const textBindings: Record<string, string> = {};
      const serviceBindings = new Set<string>();
      const durableBindings = new Set<string>();
      for (const b of fullRelease.graph.applicationBindings) {
        if (b.text !== undefined) textBindings[b.name] = b.text;
        if (b.service !== undefined) serviceBindings.add(b.name);
        if (b.durable !== undefined) durableBindings.add(b.name);
      }
      const secretNames = new Set(
        fullRelease.graph.secretBindings.map((s) => s.name),
      );
      return {
        ...textBindings,
        DB: appRuntime.db,
        MEDIA: appRuntime.media,
        JOBS: { send: async () => {} },
        ASSETS: { fetch: async () => new Response("fixture", { status: 404 }) },
        COMMUNITY_DEPLOYMENT_PROFILE_JSON:
          fullRelease.graph.directoryRuntimeBinding,
        COMMUNITY_PUBLISHER_PRIVATE_KEY: publisherKey,
        ...(secretNames.has("KARAOKE_SIGNER_PRIVATE_KEY")
          ? { KARAOKE_SIGNER_PRIVATE_KEY: publisherKey }
          : {}),
        ...(secretNames.has("DANCE_PUBLISHER_PRIVATE_KEY")
          ? { DANCE_PUBLISHER_PRIVATE_KEY: publisherKey }
          : {}),
        ...(durableBindings.has("SPEECH_BUDGET")
          ? { SPEECH_BUDGET: speechBudget.env.SPEECH_BUDGET }
          : {}),
        ...(serviceBindings.has("KARAOKE_OPERATOR")
          ? {
              KARAOKE_OPERATOR: {
                fetch: async () => new Response("unused", { status: 500 }),
              },
            }
          : {}),
        ...(serviceBindings.has("DANCE_PRIVATE_V2_RENDERER")
          ? {
              DANCE_PRIVATE_V2_RENDERER: {
                fetch: async () => new Response("unused", { status: 500 }),
              },
            }
          : {}),
        MANAGED_RELEASE_SERVICE: {
          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            callManagedWorker(
              input instanceof Request ? input : new Request(input, init),
            ),
        },
        COMMUNITY_PIN_SERVICE: {
          fetch: async () => new Response("unused", { status: 503 }),
        },
        CATALOG_ACCOUNT_FENCE: async () => {
          throw new Error("unexpected_catalog_account_fence_during_readback");
        },
      } as unknown as CommunityEnv;
    };
    const grant2Digest = ownerGrantDigest(grant2);
    const grant1Digest = ownerGrantDigest(grant1);
    const upstreamServer = createHttpsServer(
      { key: upstreamCert.key, cert: upstreamCert.cert },
      async (req, res) => {
        try {
          const env = await buildGen2CommunityEnv();
          const response = await communityFetch(
            new Request(`${origin}${req.url ?? "/"}`, {
              method: req.method ?? "GET",
            }),
            env,
          );
          const body = Buffer.from(await response.arrayBuffer());
          const outHeaders: Record<string, string> = {};
          response.headers.forEach((value, key) => {
            outHeaders[key] = value;
          });
          res.writeHead(response.status, outHeaders).end(body);
        } catch (error) {
          res
            .writeHead(500, { "content-type": "text/plain" })
            .end(
              error instanceof Error
                ? (error.stack ?? error.message)
                : String(error),
            );
        }
      },
    );
    startUpstream = async () => {
      if (upstreamServer.listening) return;
      await new Promise<void>((resolve) =>
        upstreamServer.listen(upstreamPort, "127.0.0.1", resolve),
      );
    };
    stopUpstream = async () => {
      if (!upstreamServer.listening) return;
      upstreamServer.closeAllConnections();
      await new Promise<void>((resolve) =>
        upstreamServer.close(() => resolve()),
      );
    };
    t.after(() => stopUpstream());

    // --- Branch B Step 2: Launch gen-2 stack (static policy.privatePractice, real key agent, retired gen-1 policy) ---
    const gen2Policy = makeBasePolicy(
      2,
      bindGen2Dir,
      admissionGen2Dir,
      nowMs - 30_000,
      nowMs + 3_600_000,
      {
        privatePractice: ppPolicy, // STATIC policy.privatePractice (NO privatePracticeTemplate!)
        retiredBindingPolicyFile: retiredGen1PolicyFile,
        retiredBindingPolicyDigest: canonicalDigest(signedGen1Policy),
      },
    );
    const signedGen2Policy = signRecord(gen2Policy, trust, pkcs8);
    const gen2PolicyFile = join(work, "gen2-policy.json");
    await writeFile(gen2PolicyFile, canonical(signedGen2Policy) + "\n", {
      mode: 0o600,
    });
    const gen2TargetDigest = web2TargetDigest(
      gen2Policy.target,
      gen2Policy.ingress,
      gen2Policy.nativeRuntimeDirectory,
    );

    const signingKeyFile = join(agentDir, "issuer.pkcs8");
    const pubKeyFile = join(agentDir, "publisher.key");
    const credKeyFile = join(agentDir, "managed-cred.key");
    await writeFile(signingKeyFile, pkcs8, { mode: 0o600 });
    await writeFile(pubKeyFile, Buffer.from(publisherKey.slice(2), "hex"), {
      mode: 0o600,
    });
    const credBytes = Buffer.from(managedCredentialSecret, "utf8");
    await writeFile(credKeyFile, credBytes, { mode: 0o600 });
    const authKey = randomBytes(32);

    const retainedSidecarPath = join(wizardDir, "web2-activation-sidecar.json");
    const retainedSidecarBytes = await readFile(retainedSidecarPath, "utf8");
    assert.equal(gen2Policy.privatePracticeTemplate, undefined);
    assert(gen2Policy.privatePractice !== undefined);
    let pendingSidecarReceiptLookups = 0;
    let pendingActivationContractReads = 0;
    const observedGen2Chain: Web2ChainAuthority = {
      ...ctx.chain,
      client: {
        ...ctx.chain.client,
        getTransactionReceipt: async (args) => {
          if (
            args.hash.toLowerCase() ===
              retainedSidecar.transactionHash.toLowerCase() &&
            new Error().stack?.includes(
              "readConfirmedPendingPrivatePracticeActivation",
            )
          ) {
            pendingSidecarReceiptLookups++;
          }
          return ctx.chain.client.getTransactionReceipt(args);
        },
        readContract: async (args) => {
          const target = args.address?.toLowerCase();
          if (
            (target === ctx.danceVerdicts.toLowerCase() &&
              (args.functionName === "ownerContext" ||
                args.functionName === "isAdmitted")) ||
            (target === ctx.learningResults.toLowerCase() &&
              args.functionName === "isAdmitted")
          ) {
            pendingActivationContractReads++;
          }
          return ctx.chain.client.readContract(args);
        },
      },
    };

    const startGen2Stack = async (opSuffix: string) => {
      const localCleanups: Array<() => Promise<void> | void> = [];
      try {
        const opLeaseDir = join(leaseDir, opSuffix);
        await mkdir(opLeaseDir, { recursive: true, mode: 0o700 });
        const lease = await acquireOperation(
          opLeaseDir,
          `gen2-lease-${opSuffix}`,
          hostInstallationId,
          { kind: "gen2-branch-b" },
          selfIdentity.pidNamespace,
        );
        const agentSock = join(agentDir, `agent-${opSuffix}.sock`);
        const agent = await startManagedKeyAgent({
          socket: agentSock,
          directory: agentDir,
          installationId: hostInstallationId,
          authenticationKey: authKey,
          lease,
          keys: [
            {
              ref: "community-publisher",
              generation: 1,
              path: pubKeyFile,
              bytes: 32,
            },
            {
              ref: "managed-credential",
              generation: 1,
              path: credKeyFile,
              bytes: credBytes.length,
            },
          ],
          signingKeyFile,
          trust,
          permittedProfileDigests: new Set(),
          web2Signing: {
            directory: handoffDir,
            admissions: [
              {
                purpose: "full-release",
                generation: 2,
                bootstrapFile: bootstrap.file,
                durableScope,
              },
              {
                purpose: "application-release",
                generation: 2,
                bootstrapFile: bootstrap.file,
                durableScope,
              },
              {
                purpose: "host-admission",
                generation: 2,
                releaseArtifactDigest: bootstrap.body.artifactDigest,
                targetDigest: gen2TargetDigest,
                hostFingerprint,
              },
              {
                purpose: "install-plan",
                generation: 2,
                durableScope,
                releaseArtifactDigest: bootstrap.body.artifactDigest,
                releaseSourceDigest: bootstrap.body.sourceDigest,
                targetDigest: gen2TargetDigest,
                hostFingerprint,
                registeredPlan: {
                  currentAdmissionFile: gen2Policy.currentAdmissionFile,
                  boundRuntimeFile: join(bindGen2Dir, "web2-bound-runtime.json"),
                  registrationAuthority: {
                    registrar: registrarAccount.address.toLowerCase() as Address,
                    registrarRevision: "1",
                    maxSafeBlockAgeSeconds: "600",
                  },
                  bindingPolicyFile: gen2PolicyFile,
                },
              },
              {
                purpose: "publishing-activation",
                generation: 2,
                installPlanFile: join(bindGen2Dir, "web2-original.json"),
              },
            ],
          },
          capturedRoots: [],
        });
        localCleanups.push(() => agent.close());
        const keyClient = await createManagedKeyClient({
          socket: agentSock,
          installationId: hostInstallationId,
          authenticationKey: authKey,
          lease,
          web2SigningDirectory: handoffDir,
        });
        localCleanups.push(() => keyClient.dispose());
        const managedInputs = await createWeb2ManagedServiceInputs({
          record: installedManagedRecord,
          trust,
          key: keyClient,
          lease,
          now: () => Math.floor(Date.now() / 1000),
          currentInstalled: async () => installedManagedRecord,
          transport: callManagedWorker,
        });

        const bootstrapInst = await createWeb2BootstrapInstallation(
          {
            bootstrap: bootstrap.signed,
            trust,
            policy: signedGen2Policy,
            lease,
            chain: observedGen2Chain,
            now: Date.now,
            publishing: {
              directory: wizardDir,
              grants: managedInputs.managedGrant,
              publisher: managedInputs.publisher,
            },
            signRelease: (body) =>
              keyClient.signWeb2Record({
                purpose: "full-release",
                body,
                generation: 2,
              }) as Promise<SignedRecord<FullRelease>>,
            signApplicationRelease: (body) =>
              keyClient.signWeb2Record({
                purpose: "application-release",
                body,
                generation: 2,
              }) as Promise<SignedRecord<typeof body>>,
            signAdmission: (body) =>
              keyClient.signWeb2Record({
                purpose: "host-admission",
                body,
                generation: 2,
              }) as Promise<SignedRecord<Web2HostAdmission>>,
            signProfile: (body, generation, registrationWitness) =>
              keyClient.signWeb2Record({
                purpose: "install-plan",
                body,
                generation,
                ...(registrationWitness ? { registrationWitness } : {}),
              }) as Promise<SignedRecord<Web2InstallPlan>>,
          },
          wizardDir,
          new AbortController().signal,
        );
        localCleanups.push(() => bootstrapInst.shutdownService());
        await bootstrapInst.resumeOriginal();

        const setup = await createWeb2Setup(wizardDir, {
          policy: ctx.hostedPolicy,
          notice: ctx.notice,
          deployment: {
            postingPeriod: ctx.deployment.postingPeriod,
            rpcUrl: ctx.deployment.rpcUrl,
            ipfsGateways: ctx.deployment.ipfsGateways,
            managedOrigin: ctx.deployment.managedOrigin,
            posts: ctx.deployment.posts,
            freshness: ctx.deployment.freshness,
          },
          configuration: {
            operatorPayments: ctx.configRev1.operatorPayments,
            signingKeyId: ctx.configRev1.feed.signingKeyId,
            policies: ctx.configRev1.policies,
          },
          pinConfiguration: async (pin) => {
            ipfs.put(pin.uri, pin.bytes);
          },
          hostInstallationId,
          publisherProof: managedInputs.publisher,
          publishing: {
            chain: ctx.chain,
            grants: managedInputs.managedGrant,
            resolvePrivatePracticeRevision: async () => ({
              learningContract: ctx.learningResults,
              configurationRevision: 2,
            }),
          },
          // Static policy.privatePractice skips template activation handler (activation: undefined).
          installation: bootstrapInst.port,
          speechCredential: {
            status: async () => ({
              generation: 1,
              savedAt: nowSec,
              check: { checkedAt: nowSec },
              observation: { outcome: "ok", checkedAt: nowSec },
              definitiveObservation: { outcome: "ok", checkedAt: nowSec },
            }),
          } as never,
        });

        const server = createWizardServer(
          undefined,
          distDir,
          { infisical: false, cloudflare: false },
          { web2: setup, authorizeWeb2: async () => {} },
        );
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        localCleanups.push(async () => {
          server.closeAllConnections();
          await new Promise<void>((r) => server.close(() => r()));
        });
        const addr = server.address();
        assert(addr && typeof addr === "object");
        const wizardOrigin = `http://127.0.0.1:${addr.port}`;

        const state = async () => {
          const r = await fetch(`${wizardOrigin}/api/web2/state`);
          assert.equal(r.status, 200);
          return (await r.json()) as {
            csrf: string;
            view: Record<string, any>;
          };
        };
        const post = async (
          action: string,
          body: Record<string, unknown> = {},
        ) => {
          const s = await state();
          const r = await fetch(`${wizardOrigin}/api/web2/${action}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: wizardOrigin,
              "x-wizard-token": s.csrf,
            },
            body: JSON.stringify({ ...body, revision: s.view.revision }),
          });
          const json = (await r.json()) as Record<string, any>;
          return { status: r.status, json };
        };

        let closed = false;
        return {
          state,
          post,
          async close() {
            if (closed) return;
            closed = true;
            for (const fn of localCleanups.reverse()) {
              await fn();
            }
          },
        };
      } catch (err) {
        for (const fn of localCleanups.reverse()) {
          await Promise.resolve(fn()).catch(() => {});
        }
        throw err;
      }
    };

    const countChainEvents = async () => {
      const [
        boundLogs,
        configLogs,
        danceCmdLogs,
        controllerNonce,
        registrarNonce,
        publisherNonce,
        adminNonce,
        moderatorNonce,
        recognitionSignerNonce,
        latestBlockNumber,
      ] = await Promise.all([
        ctx.client.getLogs({
          address: ctx.directory,
          event: directoryV3Abi.find(
            (e) => e.type === "event" && e.name === "CommunityBound",
          )!,
          args: { communityId: ctx.communityId },
          fromBlock: 0n,
          toBlock: "latest",
        }),
        ctx.client.getLogs({
          address: ctx.directory,
          event: directoryV3Abi.find(
            (e) => e.type === "event" && e.name === "ConfigurationPublished",
          )!,
          args: { communityId: ctx.communityId },
          fromBlock: 0n,
          toBlock: "latest",
        }),
        ctx.client.getLogs({
          address: ctx.danceVerdicts,
          event: danceVerdictsAbi.find(
            (e) => e.type === "event" && e.name === "CommandAppliedV2",
          )!,
          fromBlock: 0n,
          toBlock: "latest",
        }),
        ctx.client.getTransactionCount({
          address: controllerAccount.address,
        }),
        ctx.client.getTransactionCount({
          address: registrarAccount.address,
        }),
        ctx.client.getTransactionCount({
          address: publisherAccount.address,
        }),
        ctx.client.getTransactionCount({
          address: adminAccount.address,
        }),
        ctx.client.getTransactionCount({
          address: moderatorAccount.address,
        }),
        ctx.client.getTransactionCount({
          address: recognitionSignerAccount.address,
        }),
        ctx.client.getBlockNumber(),
      ]);
      let totalBlockTransactions = 0;
      for (let b = 0n; b <= latestBlockNumber; b++) {
        const block = await ctx.client.getBlock({ blockNumber: b });
        totalBlockTransactions += block.transactions.length;
      }
      return {
        boundCount: boundLogs.length,
        configCount: configLogs.length,
        danceCmdCount: danceCmdLogs.length,
        controllerNonce,
        registrarNonce,
        publisherNonce,
        adminNonce,
        moderatorNonce,
        recognitionSignerNonce,
        totalBlockTransactions,
      };
    };
    const chainBefore = await countChainEvents();
    assert.equal(chainBefore.boundCount, 1);
    assert.equal(chainBefore.configCount, 2);
    assert.equal(chainBefore.danceCmdCount, 1);
    assert(chainBefore.registrarNonce >= 1);
    assert(chainBefore.controllerNonce >= 2);

    let stack = await startGen2Stack("run1");
    t.after(() => stack.close());

    const initial = await stack.state();
    assert.equal(initial.view.installationReselectionAvailable, true);
    assert.equal(initial.view.activation, null);

    // 1. POST /api/web2/installation-reselect
    const reselectRes = await stack.post("installation-reselect", {
      planId,
      planDigest: canonicalDigest(gen1Plan),
    });
    assert.equal(
      reselectRes.status,
      200,
      `installation-reselect failed: ${JSON.stringify(reselectRes.json)}`,
    );
    assert.equal(reselectRes.json.view.installPlan, null);
    assert.equal(reselectRes.json.view.observation, null);

    // 2. Fresh Approval 3 (Window 2): publishing-prepare -> publishing-authorize -> publishing-attach (REAL managed Worker!)
    const pubPrep = await stack.post("publishing-prepare", {
      ownerWallet: ctx.configRev1.controller,
      rolesReviewed: true,
    });
    assert.equal(
      pubPrep.status,
      200,
      `publishing-prepare failed: ${JSON.stringify(pubPrep.json)}`,
    );
    const pubSig = await controllerAccount.signTypedData(
      pubPrep.json.view.publishing.typedData,
    );
    const pubAuth = await stack.post("publishing-authorize", {
      signature: pubSig,
      requestDigest: pubPrep.json.view.publishing.requestDigest,
      reviewed: true,
    });
    assert.equal(
      pubAuth.status,
      200,
      `publishing-authorize failed: ${JSON.stringify(pubAuth.json)}`,
    );
    const pubAttach = await stack.post("publishing-attach", {});
    assert.equal(
      pubAttach.status,
      200,
      `publishing-attach failed: ${JSON.stringify(pubAttach.json)}`,
    );
    assert.equal(pubAttach.json.view.publishing.attached, true);
    assert.equal(pubAttach.json.view.publishing.live, true);

    // 3. Gen-2 installation-prepare -> real managed key agent signs rev-2 Web2InstallPlan!
    const instPrep = await stack.post("installation-prepare", {});
    assert.equal(
      instPrep.status,
      200,
      `installation-prepare failed: ${JSON.stringify(instPrep.json)}`,
    );
    const gen2PlanSummary = instPrep.json.view.installPlan;
    assert(gen2PlanSummary);
    assert.equal(gen2PlanSummary.binding.generation, 2);
    assert.equal(gen2PlanSummary.summary.registrationTransaction, ctx.regTxHash);

    const gen2PlanRecord = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
      join(bindGen2Dir, "web2-original.json"),
    );
    const gen2PlanBody = verifyRecord(gen2PlanRecord, trust);
    assert.equal(gen2PlanBody.generation, 2);
    assert.equal(
      gen2PlanBody.enrollment.schema,
      "pirate.linux-web2-enrollment-evidence/1",
    );
    assert.equal(gen2PlanBody.enrollment.configurationRevision, 2);
    const expectedRev2Config = validateWeb2Configuration(
      {
        ...structuredClone(ctx.configRev1),
        configurationRevision: 2,
        learningRecords: ctx.learningResults,
      },
      parseWeb2ProfileDocument(ctx.directoryProfile),
    );
    assert.equal(
      gen2PlanBody.enrollment.configurationSha256,
      canonicalDigest(expectedRev2Config),
    );
    assert.equal(
      "0x" + gen2PlanBody.enrollment.configurationSha256,
      retainedSidecar.configurationSha256,
    );

    // 4. Gen-2 Approval 2 (install) -> creates/starts container, starts fake-caddy, passes waitForCommunityIngress!
    const gen2InstallSig = await controllerAccount.signTypedData(
      instPrep.json.view.installationChallenge,
    );
    const installRes = await stack.post("install", {
      planId: gen2PlanSummary.planId,
      planDigest: gen2PlanSummary.planDigest,
      approved: true,
      installationSignature: gen2InstallSig,
    });
    assert.equal(
      installRes.status,
      200,
      `gen-2 install failed: ${JSON.stringify(installRes.json)}`,
    );
    assert.equal(installRes.json.view.observation.state, "running");
    assert.equal(installRes.json.view.activation, null);

    const fetchCapabilitiesThroughIngress = async () => {
      const capsRes = await new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = httpsRequest(
            {
              hostname: "127.0.0.1",
              port: httpsPort,
              servername: "branch-b.web2.example",
              ca: ingressCert.cert,
              path: "/api/capabilities",
              headers: { host: "branch-b.web2.example" },
            },
            (res) => {
              let data = "";
              res.setEncoding("utf8");
              res.on("data", (c) => (data += c));
              res.on("end", () =>
                resolve({ status: res.statusCode ?? 0, body: data }),
              );
            },
          );
          req.on("error", reject);
          req.end();
        },
      );
      assert.equal(
        capsRes.status,
        200,
        `GET /api/capabilities failed (${capsRes.status}): ${capsRes.body}`,
      );
      return JSON.parse(capsRes.body) as Record<string, unknown>;
    };

    // Before authorized Dance host preparation, real /api/capabilities must not
    // fabricate dance_host_context.
    const preDanceCaps = await fetchCapabilitiesThroughIngress();
    assert.equal(preDanceCaps.dance, undefined);

    // Prepare private-v2 Dance host state using the exact gen-2 bound policy JSON
    // (reusing the real production preparePrivateDanceState helper).
    const gen2EnvForDance = await buildGen2CommunityEnv();
    assert(gen2EnvForDance.DANCE_PRIVATE_V2_POLICY_JSON);
    const gen2DancePolicy = JSON.parse(
      gen2EnvForDance.DANCE_PRIVATE_V2_POLICY_JSON,
    ) as DancePrivatePolicyV2;
    const preparedDance = await preparePrivateDanceState({
      db: appRuntime.db,
      config: expectedRev2Config,
      policy: gen2DancePolicy,
      policyHash: hashJson(gen2DancePolicy),
      current: () => {},
    });
    assert.equal(preparedDance.revision, 1);

    // --- Gate (b) & Gate (c) verification helper (run BOTH before AND after cold restart!) ---
    const verifyGateBAndRealManagedHealth = async (phase: string) => {
      const chainNow = await countChainEvents();
      assert.deepEqual(
        chainNow,
        chainBefore,
        `${phase}: zero new registration or activation sends allowed`,
      );

      // 0. Static Branch B skips pending-activation code even with
      //    web2-activation-sidecar.json retained on disk in wizardDir.
      assert.equal(
        await readFile(retainedSidecarPath, "utf8"),
        retainedSidecarBytes,
        `${phase}: retained web2-activation-sidecar.json must stay intact in state`,
      );
      await assert.rejects(
        () =>
          readFile(
            join(bindGen2Dir, "web2-private-practice-activation.json"),
            "utf8",
          ),
        { code: "ENOENT" },
      );
      assert.equal(
        pendingSidecarReceiptLookups,
        0,
        `${phase}: static gen-2 policy must not invoke pending-activation receipt verification`,
      );
      assert.equal(
        pendingActivationContractReads,
        0,
        `${phase}: static gen-2 policy must not invoke pending-activation LearningResultsV5/DanceVerdictsV2 contract reads`,
      );

      // 1. Exact retained Approval 4 tx hash and receipt + ConfigurationPublished event.
      const sidecarDisk = JSON.parse(
        await readFile(join(wizardDir, "web2-activation-sidecar.json"), "utf8"),
      ) as typeof retainedSidecar;
      assert.equal(sidecarDisk.transactionHash, approval4TxHash.toLowerCase());
      const receipt = await ctx.client.getTransactionReceipt({
        hash: sidecarDisk.transactionHash,
      });
      assert.equal(receipt.status, "success");
      const matchedEvent = receipt.logs.some((log) => {
        if (log.address.toLowerCase() !== ctx.directory) return false;
        try {
          const decoded = decodeEventLog({
            abi: directoryV3Abi,
            eventName: "ConfigurationPublished",
            data: log.data,
            topics: log.topics,
            strict: true,
          });
          return (
            decoded.args.communityId.toLowerCase() === ctx.communityId &&
            decoded.args.revision === 2n &&
            decoded.args.learningRecords.toLowerCase() === ctx.learningResults &&
            decoded.args.sha256Digest.toLowerCase() ===
              sidecarDisk.configurationSha256 &&
            decoded.args.uri === sidecarDisk.configurationUri
          );
        } catch {
          return false;
        }
      });
      assert.equal(
        matchedEvent,
        true,
        `${phase}: retained Approval 4 receipt must carry exact rev-2 ConfigurationPublished event`,
      );

      // 2. Approved rev-2 configuration hash at safe block.
      const read = await readWeb2Community(
        ctx.client,
        parseWeb2ProfileDocument(ctx.directoryProfile),
        {
          now: () => BigInt(Math.floor(Date.now() / 1000)),
          maxSafeBlockAgeSeconds: 600n,
        },
        ipfs.send,
      );
      assert.equal(read.eligibility.status, "available");
      assert(read.blockNumber >= receipt.blockNumber);
      assert.equal(read.config.configurationRevision, 2);
      assert.equal(canonical(read.config), canonical(expectedRev2Config));
      assert.equal(hashJson(read.config), sidecarDisk.configurationSha256);
      assert.equal(
        hashJson(read.config),
        "0x" + gen2PlanBody.enrollment.configurationSha256,
      );

      // 3. LearningResultsV5.isAdmitted(), DanceVerdictsV2.isAdmitted(), DanceVerdictsV2.ownerContext() + expiry at safe block.
      const [lrAdmitted, dvAdmitted, ownerCtx] = await Promise.all([
        ctx.client.readContract({
          address: ctx.learningResults,
          abi: learningResultsV5Abi,
          functionName: "isAdmitted",
          blockNumber: read.blockNumber,
        }),
        ctx.client.readContract({
          address: ctx.danceVerdicts,
          abi: danceVerdictsAbi,
          functionName: "isAdmitted",
          blockNumber: read.blockNumber,
        }),
        ctx.client.readContract({
          address: ctx.danceVerdicts,
          abi: danceVerdictsAbi,
          functionName: "ownerContext",
          blockNumber: read.blockNumber,
        }),
      ]);
      assert.equal(Boolean(lrAdmitted), true, `${phase}: LearningResultsV5 admitted`);
      assert.equal(Boolean(dvAdmitted), true, `${phase}: DanceVerdictsV2 admitted`);
      const [epoch, rev, controller, wallet, validFrom, expiresAt] =
        ownerCtx as readonly [bigint, bigint, Address, Address, bigint, bigint];
      assert.equal(epoch, 1n);
      assert.equal(rev, 2n);
      assert.equal(controller.toLowerCase(), ctx.configRev1.controller);
      assert.equal(wallet.toLowerCase(), ctx.configRev1.controller);
      assert.equal(validFrom, BigInt(sidecarDisk.validFromSeconds));
      assert.equal(expiresAt, BigInt(sidecarDisk.expiresAtSeconds));

      // 4. Real managed publishing Worker /health (NO stub!):
      //    - Window 2 grant returns 200 on rev 2.
      //    - Expired Window 1 grant digest is refused (409 managed_selection_changed).
      const healthWindow2 = await callManagedWorker(
        new Request(`${managedOrigin}/health`, {
          headers: {
            "x-pirate-community": ctx.communityId,
            "x-pirate-owner-grant": grant2Digest,
            "x-pirate-pin-custody": "community",
          },
        }),
      );
      assert.equal(
        healthWindow2.status,
        200,
        `${phase}: real managed /health must return 200 for Window 2`,
      );
      const healthWindow1 = await callManagedWorker(
        new Request(`${managedOrigin}/health`, {
          headers: {
            "x-pirate-community": ctx.communityId,
            "x-pirate-owner-grant": grant1Digest,
            "x-pirate-pin-custody": "community",
          },
        }),
      );
      assert.equal(
        healthWindow1.status,
        409,
        `${phase}: expired Window 1 grant digest must be refused`,
      );
      assert.equal(
        ((await healthWindow1.json()) as { error: string }).error,
        "managed_selection_changed",
      );

      // 5. Real /api/capabilities from services/community-application.ts through local HTTPS ingress
      //    (composed with gen-2 bound runtime + real managed Worker /health!).
      const healthHitsBeforeCaps = managedHealthHits;
      const caps = await fetchCapabilitiesThroughIngress();
      assert(
        managedHealthHits > healthHitsBeforeCaps,
        `${phase}: /api/capabilities must call real managed Worker /health`,
      );
      assert.equal(caps.schema, "pirate.community-capabilities/1");
      assert.equal(caps.signIn, true);
      assert.equal(caps.membership, false);
      assert.equal(caps.upload, true);
      assert.equal(caps.publication, true);
      assert.equal(caps.study, true);
      assert.equal(caps.studyRuntime, "private-v5");
      assert.equal(caps.learningServiceMode, "internal");
      assert.equal(
        Object.hasOwn(caps, "karaoke"),
        false,
        `${phase}: /api/capabilities must omit karaoke key`,
      );
      assert.deepEqual(caps.dance, {
        version: "pirate.dance-capability/2",
        communityId: ctx.communityId,
        captureProfile: "private-v2",
        media: {
          version: "pirate.community-media/1",
          purpose: "private-review",
          policyVersion: "pirate.dance-private/1",
          maximumBytes: MAX_MEDIA_BYTES,
        },
      });
    };

    // Gate (b) check BEFORE cold restart:
    await verifyGateBAndRealManagedHealth("before-cold-restart");

    // --- FULL COLD RESTART of gen-2 stack ---
    await stack.close();
    await anvil.mineSync(3);

    stack = await startGen2Stack("cold-restart");
    const statusAfterRestart = await stack.post("installation-status", {});
    assert.equal(
      statusAfterRestart.status,
      200,
      `installation-status after cold restart failed: ${JSON.stringify(statusAfterRestart.json)}`,
    );
    assert.equal(statusAfterRestart.json.view.observation.state, "running");
    assert.equal(
      statusAfterRestart.json.view.installPlan.planDigest,
      gen2PlanSummary.planDigest,
    );
    assert.equal(statusAfterRestart.json.view.publishing.attached, true);
    assert.equal(statusAfterRestart.json.view.publishing.live, true);
    assert.equal(statusAfterRestart.json.view.activation, null);

    // Gate (b) check AFTER cold restart at the new safe block:
    await verifyGateBAndRealManagedHealth("after-cold-restart");
  },
);
