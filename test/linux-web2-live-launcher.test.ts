import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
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
  symlink,
  writeFile,
} from "node:fs/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { ensureRfc1918Peer } from "./fixtures/rfc1918-peer.ts";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  createPublicClient,
  http,
  keccak256,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import {
  acquireOperation,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import {
  canonicalDigest,
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import type { Web2SchemaPlan } from "../deploy/linux/web2-initialization.ts";
import type { Web2LaunchConfiguration } from "../deploy/linux/web2-launch.ts";
import {
  applyWeb2LiveToGraph,
  assertNoDirectLiveGraphBindings,
  validateWeb2LivePolicy,
  verifyWeb2LiveSecretCustody,
  WEB2_LIVE_REQUIRED_MIGRATIONS,
  validateLiveMigrations,
  type Web2LivePolicySelection,
} from "../deploy/linux/web2-live-release.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  createWeb2RuntimeBinder,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import { buildCompleteLinuxArtifacts } from "../harness/linux-full-target/build-complete-artifacts.ts";
import {
  communityMigrations,
  LIVE_BROADCAST_ADMISSION_MIGRATION,
  LIVE_INGEST_IDENTITY_MIGRATION,
  LIVE_SWARM_PUBLICATION_MIGRATION,
} from "../harness/package-migrations.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../packages/community-setup/linux-web2-profile.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { enrollmentDocument } from "../packages/community/hosted-enrollment.ts";
import { CHAT_HEADER, type LiveChatMessage, type LiveChatUpdate } from "../packages/community/live-chat.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { web2ProfileDocument } from "../packages/community/web2-directory.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { inspectLiveConfiguration } from "../services/community-live-swarm.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";

const execFileAsync = promisify(execFile);
const WORKSPACE_ROOT = process.cwd();

const DESIGNATED_HOST_KEY = ("0x" + "31".repeat(32)) as Hex;
const OTHER_MEMBER_KEY = ("0x" + "41".repeat(32)) as Hex;
const FEED_PRIVATE_KEY = "11".repeat(32);
const POSTAGE_BATCH_ID = "22".repeat(32);

function shaHex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function shaFile(filePath: string): Promise<string> {
  return shaHex(await readFile(filePath));
}

async function reservePort(host = "127.0.0.1"): Promise<number> {
  const srv = createHttpServer();
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, host, () => resolve());
  });
  const addr = srv.address();
  assert(addr && typeof addr !== "string");
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function httpsCall(input: {
  port: number;
  ca: Buffer;
  serverName: string;
  host: string;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  freshConnections?: Set<Socket>;
}) {
  return new Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: Buffer;
  }>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: input.port,
        servername: input.serverName,
        agent: input.freshConnections ? false : undefined,
        ca: input.ca,
        method: input.method ?? "GET",
        path: input.path,
        headers: {
          host: input.host,
          ...(input.headers ?? {}),
        },
        timeout: 20_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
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
    if (input.freshConnections) req.once("socket", socket => input.freshConnections!.add(socket));
    req.once("error", reject);
    req.once("timeout", () => req.destroy(new Error("https_call_timeout")));
    if (input.body !== undefined) req.write(input.body);
    req.end();
  });
}

async function waitForCondition(
  fn: () => boolean | Promise<boolean>,
  timeoutMs = 25_000,
  label = "condition",
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout_waiting_for_${label}`);
}

async function restoreWritableDir(dir: string) {
  try {
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) await restoreWritableDir(target);
      else if (entry.isFile()) await chmod(target, 0o600).catch(() => {});
    }
  } catch {
    // Best-effort cleanup for sealed release trees.
  }
}

function cookiePairFromSetCookie(
  setCookie: string | string[] | undefined,
): string {
  const list = Array.isArray(setCookie)
    ? setCookie
    : setCookie
      ? [setCookie]
      : [];
  const session = list.find((item) => item.includes("="));
  assert(session, "expected Set-Cookie header");
  return session.split(";")[0]!;
}

test("Web2 launcher reports a bounded configuration failure without echoing the private path", () => {
  const result = spawnSync(
    process.execPath,
    [
      join(WORKSPACE_ROOT, "deploy/linux/web2-launch.ts"),
      join(WORKSPACE_ROOT, "missing-\nprivate-canary", "launch.json"),
    ],
    { encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.doesNotMatch(result.stderr, /private-canary/);
  assert.ok(result.stderr.length < 256);
  const event = JSON.parse(result.stderr);
  assert.deepEqual(event, {
    event: "web2-launch-failed",
    phase: "preflight",
    step: "configuration",
    elapsedMs: event.elapsedMs,
    error: "ENOENT",
  });
  assert.ok(Number.isSafeInteger(event.elapsedMs) && event.elapsedMs >= 0);
});

test("web2-live-release enforces strict HTTPS, complete five-setting policy, secret custody, and native HTTPS boundary", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pw2-live-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await chmod(dir, 0o700);

  const hostWallet = privateKeyToAccount(DESIGNATED_HOST_KEY).address;
  const feedKeyFile = join(dir, "live-feed.key");
  const publisherKeyFile = join(dir, "publisher.key");
  await writeFile(feedKeyFile, `${FEED_PRIVATE_KEY}\n`, { mode: 0o600 });
  await writeFile(publisherKeyFile, `0x${"55".repeat(32)}\n`, { mode: 0o600 });

  assert.deepEqual(
    [...WEB2_LIVE_REQUIRED_MIGRATIONS],
    [
      LIVE_SWARM_PUBLICATION_MIGRATION,
      LIVE_BROADCAST_ADMISSION_MIGRATION,
      LIVE_INGEST_IDENTITY_MIGRATION,
    ],
  );

  const legacy = WEB2_LIVE_REQUIRED_MIGRATIONS.map((name) => "sql/" + name);
  const study = "sql/0028_study_grader_v5.sql";
  const current = "sql/0029_live.sql";
  for (let mask = 0; mask < 32; mask++) {
    const files = [...legacy, study, current].filter((_, i) => mask & (1 << i));
    const check = () => validateLiveMigrations(Object.fromEntries(files.map((name) => [name, true])));
    if ([7, 15, 24].includes(mask)) check();
    else assert.throws(check, /web2_live_migration/);
  }

  const validPolicy: Web2LivePolicySelection = {
    schema: "pirate.web2-live-policy/1",
    enabled: true,
    hostWallet,
    swarmNodeUrl: "https://swarm-node.fixture.test",
    swarmGatewayUrl: "https://swarm-gateway.fixture.test",
    postageBatchId: POSTAGE_BATCH_ID,
    feedKeyFile,
  };

  validateWeb2LivePolicy({ schema: "pirate.web2-live-policy/1", enabled: false });
  validateWeb2LivePolicy(validPolicy);

  // Disabled policy refuses extra fields.
  assert.throws(
    () =>
      validateWeb2LivePolicy({
        schema: "pirate.web2-live-policy/1",
        enabled: false,
        hostWallet,
      } as unknown as Web2LivePolicySelection),
    /web2_live_policy_unknown_field:hostWallet/,
  );

  // Inline secret literals are refused.
  assert.throws(
    () =>
      validateWeb2LivePolicy({
        ...validPolicy,
        feedPrivateKey: FEED_PRIVATE_KEY,
      } as unknown as Web2LivePolicySelection),
    /web2_live_policy_secret_literal_refused/,
  );

  // Wallet-only and each individually missing setting fail closed.
  assert.throws(
    () =>
      validateWeb2LivePolicy({
        schema: "pirate.web2-live-policy/1",
        enabled: true,
        hostWallet,
      } as unknown as Web2LivePolicySelection),
    /web2_live_swarm_node_url_invalid/,
  );
  for (const [field, pattern] of [
    ["hostWallet", /web2_live_host_wallet_invalid/],
    ["swarmNodeUrl", /web2_live_swarm_node_url_invalid/],
    ["swarmGatewayUrl", /web2_live_swarm_gateway_url_invalid/],
    ["postageBatchId", /web2_live_postage_batch_id_invalid/],
    ["feedKeyFile", /web2_live_feed_key_file_invalid/],
  ] as const) {
    const partial = { ...validPolicy } as Record<string, unknown>;
    delete partial[field];
    assert.throws(
      () => validateWeb2LivePolicy(partial as unknown as Web2LivePolicySelection),
      pattern,
    );
  }

  // Strict HTTPS at the signed install/binder boundary rejects loopback, non-HTTPS HTTP, queries, and fragments.
  for (const badUrl of [
    "http://127.0.0.1:1633",
    "http://localhost:1633",
    "http://swarm.fixture.test",
    "https://user:pass@swarm.fixture.test",
    "https://swarm.fixture.test/base?region=test",
    "https://swarm.fixture.test/?",
    "https://swarm.fixture.test/#frag",
  ]) {
    assert.throws(
      () => validateWeb2LivePolicy({ ...validPolicy, swarmNodeUrl: badUrl }),
      /web2_live_swarm_node_url_invalid/,
    );
    assert.throws(
      () => validateWeb2LivePolicy({ ...validPolicy, swarmGatewayUrl: badUrl }),
      /web2_live_swarm_gateway_url_invalid/,
    );
  }

  // Zero wallet, zero batch ID, and non-canonical feedKeyFile are refused.
  assert.throws(
    () =>
      validateWeb2LivePolicy({
        ...validPolicy,
        hostWallet: `0x${"00".repeat(20)}`,
      }),
    /web2_live_host_wallet_invalid/,
  );
  assert.throws(
    () =>
      validateWeb2LivePolicy({
        ...validPolicy,
        postageBatchId: "00".repeat(32),
      }),
    /web2_live_postage_batch_id_invalid/,
  );
  assert.throws(
    () =>
      validateWeb2LivePolicy({
        ...validPolicy,
        feedKeyFile: "../live-feed.key",
      }),
    /web2_live_feed_key_file_invalid/,
  );

  // Native runtime inspectLiveConfiguration defaults to HTTPS-only when NATIVE_APPLICATION_ORIGINAL_JSON is present.
  const nativeLoopback = inspectLiveConfiguration({
    LIVE_HOST_WALLET: hostWallet,
    LIVE_SWARM_NODE_URL: "http://127.0.0.1:1633",
    LIVE_SWARM_GATEWAY_URL: "http://127.0.0.1:1634",
    LIVE_SWARM_POSTAGE_BATCH_ID: POSTAGE_BATCH_ID,
    LIVE_SWARM_FEED_PRIVATE_KEY: FEED_PRIVATE_KEY,
    NATIVE_APPLICATION_ORIGINAL_JSON: '{"schema":"pirate.web2-native-application-original/1"}',
  } as Parameters<typeof inspectLiveConfiguration>[0]);
  assert.equal(nativeLoopback.status, "incomplete");
  assert.deepEqual(nativeLoopback.invalid, [
    "LIVE_SWARM_NODE_URL",
    "LIVE_SWARM_GATEWAY_URL",
  ]);

  // Runtime inspectLiveConfiguration also rejects query-bearing Swarm base URLs.
  const queryEndpointCheck = inspectLiveConfiguration({
    LIVE_HOST_WALLET: hostWallet,
    LIVE_SWARM_NODE_URL: "https://swarm-node.fixture.test/base?region=test",
    LIVE_SWARM_GATEWAY_URL: "https://swarm-gateway.fixture.test/base?region=test",
    LIVE_SWARM_POSTAGE_BATCH_ID: POSTAGE_BATCH_ID,
    LIVE_SWARM_FEED_PRIVATE_KEY: FEED_PRIVATE_KEY,
  });
  assert.equal(queryEndpointCheck.status, "incomplete");
  assert.deepEqual(queryEndpointCheck.invalid, [
    "LIVE_SWARM_NODE_URL",
    "LIVE_SWARM_GATEWAY_URL",
  ]);

  const baseGraph: NativeGraph = {
    installationId: "inst-live-unit",
    durableScope: "a".repeat(64),
    releaseRoot: "/opt/pirate/release",
    schemaPath: "/opt/pirate/release/workerd.capnp",
    stateRoots: {
      configuration: join(dir, "cfg"),
      database: join(dir, "db"),
      objects: join(dir, "obj"),
      jobs: join(dir, "jobs"),
      scheduler: join(dir, "sched"),
      readiness: join(dir, "ready"),
    },
    socket: "/run/user/1000/live-unit.sock",
    applicationBindings: [],
    actors: [],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    queueConfiguration: { scope: "a".repeat(64) },
    maintenanceConfiguration: { scope: "a".repeat(64) },
    directoryRuntimeBinding: "{}",
    allowedOrigins: ["https://swarm-node.fixture.test"],
    secretBindings: [{ name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile }],
    listenAddress: "127.0.0.1:8443",
    tls: { keyFile: "/etc/ssl/key.pem", certificateFile: "/etc/ssl/cert.pem" },
    migrationPlanFile: "/opt/pirate/release/migration-plan.json",
    probePlanFile: "/etc/pirate/probe.json",
    readbackKeyFile: "/etc/pirate/readback.key",
  };

  // Direct LIVE_* bindings in base graph are refused.
  assert.throws(
    () =>
      assertNoDirectLiveGraphBindings({
        ...baseGraph,
        applicationBindings: [{ name: "LIVE_HOST_WALLET", text: hostWallet }],
      }),
    /web2_live_direct_graph_binding_refused/,
  );

  // Disabled/absent policy leaves graph untouched and passes custody check.
  const offResult = applyWeb2LiveToGraph(baseGraph, {
    schema: "pirate.web2-live-policy/1",
    enabled: false,
  });
  assert.equal(offResult.liveEnabled, false);
  assert.equal(offResult.graph.applicationBindings.length, 0);
  await verifyWeb2LiveSecretCustody(offResult.graph);

  // Node origin not in allowedOrigins fails closed.
  assert.throws(
    () =>
      applyWeb2LiveToGraph(
        { ...baseGraph, allowedOrigins: [] },
        validPolicy,
      ),
    /web2_live_swarm_node_origin_not_allowed/,
  );

  // Distinct secret file requirement.
  assert.throws(
    () =>
      applyWeb2LiveToGraph(baseGraph, {
        ...validPolicy,
        feedKeyFile: publisherKeyFile,
      }),
    /web2_live_secret_files_must_be_distinct/,
  );

  // Complete enabled policy wires 4 applicationBindings + 1 secretBinding and passes custody.
  const enabledResult = applyWeb2LiveToGraph(baseGraph, validPolicy);
  assert.equal(enabledResult.liveEnabled, true);
  assert.deepEqual(
    enabledResult.graph.applicationBindings.map((b) => b.name),
    [
      "LIVE_HOST_WALLET",
      "LIVE_SWARM_NODE_URL",
      "LIVE_SWARM_GATEWAY_URL",
      "LIVE_SWARM_POSTAGE_BATCH_ID",
    ],
  );
  assert.ok(
    enabledResult.graph.secretBindings.some(
      (b) => b.name === "LIVE_SWARM_FEED_PRIVATE_KEY" && b.path === feedKeyFile,
    ),
  );
  await verifyWeb2LiveSecretCustody(enabledResult.graph);

  // Partial graph at launcher custody check fails closed for wallet-only and each missing key.
  await assert.rejects(
    () =>
      verifyWeb2LiveSecretCustody({
        ...baseGraph,
        applicationBindings: [{ name: "LIVE_HOST_WALLET", text: hostWallet.toLowerCase() }],
      }),
    /web2_live_configuration_incomplete:LIVE_SWARM_NODE_URL,LIVE_SWARM_GATEWAY_URL,LIVE_SWARM_POSTAGE_BATCH_ID,LIVE_SWARM_FEED_PRIVATE_KEY/,
  );

  // World-readable key, symlink key, all-zero key, and out-of-range key fail closed without leaking key bytes.
  await chmod(feedKeyFile, 0o644);
  await assert.rejects(() => verifyWeb2LiveSecretCustody(enabledResult.graph));
  await chmod(feedKeyFile, 0o600);

  const linkPath = join(dir, "live-feed-link.key");
  await symlink(feedKeyFile, linkPath);
  const linkGraph = structuredClone(enabledResult.graph);
  linkGraph.secretBindings = linkGraph.secretBindings.map((b) =>
    b.name === "LIVE_SWARM_FEED_PRIVATE_KEY" ? { ...b, path: linkPath } : b,
  );
  await assert.rejects(() => verifyWeb2LiveSecretCustody(linkGraph));

  for (const badKey of ["00".repeat(32), "ff".repeat(32), "secret-leaked-sentinel"]) {
    await writeFile(feedKeyFile, `${badKey}\n`, { mode: 0o600 });
    await assert.rejects(
      () => verifyWeb2LiveSecretCustody(enabledResult.graph),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes(badKey), false);
        return /web2_live_feed_key_invalid/.test(msg);
      },
    );
  }
  await writeFile(feedKeyFile, `${FEED_PRIVATE_KEY}\n`, { mode: 0o600 });

  // buildCompleteLinuxArtifacts enforces Web2 profile and Live migrations.
  await assert.rejects(
    () =>
      buildCompleteLinuxArtifacts({
        live: true,
        migrations: { liveSwarm: true },
      } as Parameters<typeof buildCompleteLinuxArtifacts>[0]),
    /web2_live_requires_web2_profile/,
  );
  await assert.rejects(
    () =>
      buildCompleteLinuxArtifacts({
        profile: "web2-first-song/1",
        live: true,
        web2Schema: { schema: "pirate.linux-web2-schema/1", overlays: [] },
        migrations: {
          rewards: true,
          ownerPublishing: true,
          v4: true,
          rewardClosure: true,
          media: true,
          dance: true,
        },
      } as unknown as Parameters<typeof buildCompleteLinuxArtifacts>[0]),
    /web2_live_migrations_required/,
  );
});

test(
  "packaged Linux Web2 release builder and normal full-launch.mjs qualify Live broadcast, signed-out watch, end, same-post replay, disabled install, and secret custody refusal",
  { timeout: 240_000 },
  async (t) => {
    const cleanups: Array<() => Promise<void>> = [];
    t.after(async () => {
      for (const fn of cleanups.reverse()) {
        await fn().catch(() => {});
      }
    });

    const designatedHost = privateKeyToAccount(DESIGNATED_HOST_KEY);
    const otherMember = privateKeyToAccount(OTHER_MEMBER_KEY);

    const canonicalSourceRoot = await realpath(WORKSPACE_ROOT);
    const repoReq = createRequire(join(canonicalSourceRoot, "package.json"));
    const workerdPath = await realpath(
      repoReq.resolve("@cloudflare/workerd-linux-64/bin/workerd"),
    );
    const workerdSchemaPath = await realpath(
      repoReq.resolve("workerd/workerd.capnp"),
    );
    const esbuildCLIPath = await realpath(
      repoReq.resolve("esbuild/bin/esbuild"),
    );
    const esbuildNativePath = await realpath(
      repoReq.resolve("@esbuild/linux-x64/bin/esbuild"),
    );
    const mfPkgPath = await realpath(repoReq.resolve("miniflare/package.json"));
    const mfWorkersDir = join(dirname(mfPkgPath), "dist/src/workers");
    const nodeExecPath = await realpath(process.execPath);

    const sandbox = await mkdtemp(join(tmpdir(), "pw2-live-"));
    await chmod(sandbox, 0o700);
    cleanups.push(async () => {
      await restoreWritableDir(sandbox);
      await rm(sandbox, { recursive: true, force: true });
    });

    const tsxPkgPath = join(sandbox, "tsx-package.json");
    const tsxLoaderPath = join(sandbox, "tsx-loader.mjs");
    await writeFile(
      tsxPkgPath,
      JSON.stringify({ name: "tsx", version: "4.20.6" }) + "\n",
    );
    await writeFile(tsxLoaderPath, "export {};\n");

    const runParent = process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/")
      ? process.env.PIRATE_TEST_RUN_PARENT
      : process.env.XDG_RUNTIME_DIR?.startsWith("/run/")
        ? process.env.XDG_RUNTIME_DIR
        : `/run/user/${process.getuid!()}`;
    const privateRuntimeDirectory = await mkdtemp(join(runParent, "pw2-live-"));
    await chmod(privateRuntimeDirectory, 0o700);
    cleanups.push(() =>
      rm(privateRuntimeDirectory, { recursive: true, force: true }),
    );

    const hasAmbientAncestor = async (dir: string) => {
      for (let parent = await realpath(dir); ; parent = dirname(parent)) {
        for (const name of [".git", "node_modules"]) {
          try {
            await lstat(join(parent, name));
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        if (dirname(parent) === parent) return false;
      }
    };
    let releaseRoot = join(sandbox, "release");
    if (await hasAmbientAncestor(sandbox)) {
      const releaseParent = await mkdtemp(join(runParent, "pw2-live-rel-"));
      await chmod(releaseParent, 0o700);
      cleanups.push(async () => {
        await restoreWritableDir(releaseParent);
        await rm(releaseParent, { recursive: true, force: true });
      });
      releaseRoot = join(releaseParent, "release");
    }

    const rawOutputDir = join(sandbox, "raw");
    const leaseDir = join(sandbox, "lease");
    const stateBase = join(sandbox, "state");
    const planDir = join(stateBase, "configuration");
    const disabledStateBase = join(sandbox, "disabled-state");
    const disabledPlanDir = join(disabledStateBase, "configuration");
    const wizardDir = join(sandbox, "wizard-state");
    const wizardDistDir = join(sandbox, "wizard-dist");
    const assetFixtureDir = join(sandbox, "assets-src");
    const secretsDir = join(sandbox, "sec");
    const tlsDir = join(sandbox, "tls");
    const maintenanceDir = join(sandbox, "maint");
    const dockerConfigDir = join(sandbox, "docker-cfg");
    const resourcesDir = join(sandbox, "resources");
    const dirs = {
      database: join(stateBase, "database"),
      objects: join(stateBase, "objects"),
      jobs: join(stateBase, "jobs"),
      scheduler: join(stateBase, "scheduler"),
      readiness: join(stateBase, "readiness"),
    };
    const disabledDirs = {
      database: join(disabledStateBase, "database"),
      objects: join(disabledStateBase, "objects"),
      jobs: join(disabledStateBase, "jobs"),
      scheduler: join(disabledStateBase, "scheduler"),
      readiness: join(disabledStateBase, "readiness"),
    };
    for (const d of [
      rawOutputDir,
      leaseDir,
      stateBase,
      planDir,
      disabledStateBase,
      disabledPlanDir,
      wizardDir,
      wizardDistDir,
      assetFixtureDir,
      secretsDir,
      tlsDir,
      maintenanceDir,
      dockerConfigDir,
      resourcesDir,
      ...Object.values(dirs),
      ...Object.values(disabledDirs),
    ]) {
      await mkdir(d, { recursive: true, mode: 0o700 });
      await chmod(d, 0o700);
    }

    // 1. Register Web2 community on local Anvil + Directory V3 via hostedFixture.
    const hosted = await hostedFixture({ challengeSeconds: 20 }, { chainId: 6343 });
    cleanups.push(() => hosted.close());
    hosted.state.clock = Math.floor(Date.now() / 1000) - 5;

    const originHost = "live-launcher.example";
    const origin = `https://${originHost}`;
    const recognitionSigner = privateKeyToAccount(`0x${"67".repeat(32)}`);
    const recognitionPublicProfile = {
      schema: "pirate.recognition-profile/1" as const,
      namespace: hashText("live-launcher-recognition-ns") as Hex,
      origin: "https://recognition.live-launcher.example",
      signer: recognitionSigner.address.toLowerCase() as Address,
      providerBindingSha256: hashText("live-launcher-provider") as Hex,
    };
    const recognitionProfile = {
      ...recognitionPublicProfile,
      sha256: hashJson(recognitionPublicProfile) as Hex,
    };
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

    const communityId = input.config.communityId;
    const installationId = input.config.installationId;
    const durableScope = shaHex("scope:" + installationId);

    // 2. Offline RFC1918 fixture server for RPC, IPFS, and Swarm Bee/Gateway API.
    const { peer: fixturePeer, cleanup: cleanupFixturePeer } =
      await ensureRfc1918Peer();
    cleanups.push(cleanupFixturePeer);

    const swarmUploads = new Map<string, Buffer>();
    const swarmSocChunks = new Map<string, Buffer>();
    const swarmFeeds = new Map<string, { payload: Buffer; index: number }>();
    const swarmEvents: Array<{ method: string; path: string; batch?: string }> = [];
    let holdUploadName: string | null = null;
    let notifyUploadHeld: (() => void) | null = null;
    let releaseHeldUpload: (() => void) | null = null;
    let heldUploadGate: Promise<void> | null = null;
    cleanups.push(async () => {
      releaseHeldUpload?.();
    });
    const hostedUrl = new URL(hosted.proxyUrl);
    const fixturePort = await reservePort(fixturePeer);

    const fixtureServer = createHttpServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", `http://${fixturePeer}:${fixturePort}`);
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const bodyBuf = Buffer.concat(chunks);

        if (url.pathname.startsWith("/fixture/ipfs/ipfs/")) {
          const cid = url.pathname.slice("/fixture/ipfs/ipfs/".length);
          const pinned = hosted.pins.get(`ipfs://${cid}`);
          if (!pinned) {
            res.writeHead(404);
            res.end("not_found");
            return;
          }
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(pinned.byteLength),
          });
          res.end(pinned);
          return;
        }

        if (url.pathname.startsWith("/fixture/swarm-node/")) {
          const subPath = url.pathname.slice("/fixture/swarm-node".length);
          swarmEvents.push({
            method: req.method ?? "GET",
            path: subPath,
            batch:
              typeof req.headers["swarm-postage-batch-id"] === "string"
                ? req.headers["swarm-postage-batch-id"]
                : undefined,
          });
          res.setHeader("access-control-allow-origin", "*");
          if (req.method === "POST" && subPath === "/bzz") {
            assert.equal(
              String(req.headers["swarm-postage-batch-id"] ?? "").toLowerCase(),
              POSTAGE_BATCH_ID,
            );
            if (holdUploadName && url.searchParams.get("name") === holdUploadName && heldUploadGate) {
              const gate = heldUploadGate;
              holdUploadName = null;
              notifyUploadHeld?.();
              await gate;
            }
            const reference = shaHex(bodyBuf);
            swarmUploads.set(reference, bodyBuf);
            res.writeHead(201, { "content-type": "application/json" });
            res.end(JSON.stringify({ reference }));
            return;
          }
          if (req.method === "GET" && subPath.startsWith("/bzz/")) {
            const ref = subPath.split("/")[2]!;
            const data = swarmUploads.get(ref);
            res.writeHead(data ? 200 : 404, {
              "content-type": "application/octet-stream",
            });
            res.end(data);
            return;
          }
          if (req.method === "POST" && subPath.startsWith("/soc/")) {
            assert.equal(
              String(req.headers["swarm-postage-batch-id"] ?? "").toLowerCase(),
              POSTAGE_BATCH_ID,
            );
            const parts = subPath.split("/");
            const owner = parts[2]!;
            const identifier = parts[3]!;
            const signature = (url.searchParams.get("sig") ?? "").replace(/^0x/, "");
            const prior = swarmFeeds.get(owner);
            const index = prior ? prior.index + 1 : 0;
            const payload = bodyBuf.subarray(8);
            swarmFeeds.set(owner, { payload, index });
            if (
              /^[0-9a-fA-F]{64}$/.test(identifier) &&
              /^[0-9a-fA-F]{40}$/.test(owner) &&
              /^[0-9a-fA-F]{130}$/.test(signature)
            ) {
              const address = keccak256(`0x${identifier}${owner}` as Hex).slice(2);
              swarmSocChunks.set(
                address,
                Buffer.concat([
                  Buffer.from(identifier, "hex"),
                  Buffer.from(signature, "hex"),
                  bodyBuf,
                ]),
              );
            }
            res.writeHead(201, { "content-type": "application/json" });
            res.end(JSON.stringify({ reference: shaHex(bodyBuf) }));
            return;
          }
          if (req.method === "GET" && subPath.startsWith("/chunks/")) {
            const data = swarmSocChunks.get(subPath.split("/")[2]!);
            res.writeHead(data ? 200 : 404, {
              "content-type": "application/octet-stream",
            });
            res.end(data);
            return;
          }
          if (req.method === "GET" && subPath.startsWith("/feeds/")) {
            if (subPath.endsWith("/")) {
              res.writeHead(404, { "content-type": "application/json" });
              res.end(JSON.stringify({ message: "not found", code: 404 }));
              return;
            }
            const owner = subPath.split("/")[2]!;
            const feed = swarmFeeds.get(owner);
            if (!feed) {
              res.writeHead(404, { "content-type": "application/json" });
              res.end(JSON.stringify({ message: "not found", code: 404 }));
              return;
            }
            res.writeHead(200, {
              "content-type": "application/octet-stream",
              "swarm-feed-index": feed.index.toString(16).padStart(16, "0"),
              "swarm-feed-index-next": (feed.index + 1).toString(16).padStart(16, "0"),
            });
            res.end(feed.payload);
            return;
          }
          res.writeHead(404);
          res.end();
          return;
        }

        const stripped =
          url.pathname.replace(/^\/fixture\/rpc/, "") + url.search;
        const fwd = httpRequest(
          {
            hostname: hostedUrl.hostname,
            port: Number(hostedUrl.port),
            path: stripped || "/",
            method: req.method,
            headers: { ...req.headers, host: hostedUrl.host },
          },
          (up) => {
            res.writeHead(up.statusCode ?? 502, up.headers);
            up.pipe(res);
          },
        );
        fwd.on("error", (err) => {
          if (!res.headersSent) res.writeHead(502);
          res.end(String(err));
        });
        fwd.end(bodyBuf);
      } catch (error) {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
      }
    });
    await new Promise<void>((resolve, reject) => {
      fixtureServer.once("error", reject);
      fixtureServer.listen(fixturePort, fixturePeer, () => resolve());
    });
    cleanups.push(
      () => new Promise<void>((resolve) => fixtureServer.close(() => resolve())),
    );

    // 3. Build a REAL sealed Linux Web2 release via buildCompleteLinuxArtifacts({ profile: "web2-first-song/1", live: true }).
    await writeFile(
      join(assetFixtureDir, "index.html"),
      "<!doctype html><html><body>Live Launcher Release</body></html>\n",
    );
    await writeFile(
      join(wizardDistDir, "index.html"),
      "<!doctype html><html><body>Wizard</body></html>\n",
    );
    const stubBackendPath = join(sandbox, "stub-backend.ts");
    await writeFile(stubBackendPath, "export const backendReady = true;\n");

    const migrationDir = join(
      canonicalSourceRoot,
      "apps/community-wizard/infra/migrations",
    );
    const migrationSelection = {
      rewards: true,
      ownerPublishing: true,
      v4: true,
      rewardClosure: true,
      media: true,
      dance: true,
      liveSwarm: true,
      studyGraderV5: true,
    };
    const baseMigrations = communityMigrations(
      await readdir(migrationDir),
      migrationSelection,
    );
    const split = await execFileAsync("/usr/bin/python3", [
      "-B",
      join(canonicalSourceRoot, "deploy/linux/split-migrations.py"),
      migrationDir,
      JSON.stringify(baseMigrations),
    ]);
    const migrations = JSON.parse(split.stdout) as Array<{
      name: string;
      sha256: string;
      sql: string;
      statements: string[];
    }>;
    const overlayNames = [
      "packages/community/catalog-phase-rebuild.sql",
      "packages/community/catalog-obligation.sql",
      "packages/community/native-business.sql",
    ];
    const overlaySplit = await execFileAsync("/usr/bin/python3", [
      "-B",
      join(canonicalSourceRoot, "deploy/linux/split-migrations.py"),
      canonicalSourceRoot,
      JSON.stringify(overlayNames),
      "web2-first-song/1",
    ]);
    const web2Schema: Web2SchemaPlan = {
      schema: "pirate.linux-web2-schema/1",
      overlays: JSON.parse(overlaySplit.stdout) as Web2SchemaPlan["overlays"],
    };

    const selfPid = await processIdentity(process.pid);
    assert(selfPid);
    const lease = await acquireOperation(
      leaseDir,
      "live-launcher-qual-1",
      installationId,
      { test: "linux-web2-live-launcher" },
      selfPid.pidNamespace,
    );

    const pins = JSON.parse(
      await readFile(
        join(canonicalSourceRoot, "deploy/linux/backend-pins.json"),
        "utf8",
      ),
    ) as {
      backendLicenseSha256: string;
      workerdLicenseSha256: string;
    };
    const requiredBackendSources = [
      "deploy/linux/local-install-main.ts",
      "deploy/linux/web2-local-installation.ts",
      "deploy/linux/web2-launch.ts",
      "deploy/linux/local-installation.ts",
      "deploy/linux/web2-service.ts",
      "deploy/linux/web2-runtime-binding.ts",
      "deploy/linux/web2-live-release.ts",
      "packages/community/web2-native-business-binding.ts",
    ];
    const backendModules = [
      ...(await Promise.all(
        requiredBackendSources.map(async (rel) => {
          const source = await realpath(join(canonicalSourceRoot, rel));
          return {
            source,
            output: `source/${rel}`,
            sha256: await shaFile(source),
          };
        }),
      )),
      {
        source: stubBackendPath,
        output: "source/backend.ts",
        sha256: await shaFile(stubBackendPath),
      },
    ];
    const nativeModuleSpecs = [
      ["d1/database.worker.js", "database.worker.js"],
      ["r2/bucket.worker.js", "bucket.worker.js"],
      ["shared/object-entry.worker.js", "object-entry.worker.js"],
      ["shared/index.worker.js", "shared.worker.js"],
      ["shared/zod.worker.js", "zod.worker.js"],
    ] as const;
    const nativeModules = await Promise.all(
      nativeModuleSpecs.map(async ([rel, output]) => {
        const path = await realpath(join(mfWorkersDir, rel));
        return { path, output, sha256: await shaFile(path) };
      }),
    );

    const builtComplete = await buildCompleteLinuxArtifacts({
      profile: "web2-first-song/1",
      live: true,
      sourceRoot: canonicalSourceRoot,
      assetDirectory: assetFixtureDir,
      output: releaseRoot,
      rawOutputDirectory: rawOutputDir,
      lease,
      migrations: migrationSelection,
      node: nodeExecPath,
      nodeSha256: await shaFile(nodeExecPath),
      esbuildCLI: esbuildCLIPath,
      esbuildCLISha256: await shaFile(esbuildCLIPath),
      esbuildNative: esbuildNativePath,
      esbuildNativeSha256: await shaFile(esbuildNativePath),
      signal: AbortSignal.timeout(120_000),
      environment: {
        HOME: process.env.HOME,
        PATH: "/usr/bin:/bin",
        TZ: "UTC",
        TMPDIR: tmpdir(),
      },
      backendModules,
      toolchainModules: [
        {
          source: tsxPkgPath,
          output: "toolchain/node_modules/tsx/package.json",
          sha256: await shaFile(tsxPkgPath),
        },
        {
          source: tsxLoaderPath,
          output: "toolchain/node_modules/tsx/dist/loader.mjs",
          sha256: await shaFile(tsxLoaderPath),
        },
      ],
      wizardFiles: [
        {
          source: join(wizardDistDir, "index.html"),
          path: "index.html",
          sha256: await shaFile(join(wizardDistDir, "index.html")),
        },
      ],
      actorModules: [],
      migrationPlan: migrations,
      web2Schema,
      native: { path: workerdPath, sha256: await shaFile(workerdPath) },
      schema: {
        path: workerdSchemaPath,
        sha256: await shaFile(workerdSchemaPath),
      },
      licenses: [
        {
          path: join(canonicalSourceRoot, "deploy/linux/UPSTREAM-LICENSE-MIT"),
          output: "licenses/UPSTREAM-LICENSE-MIT",
          sha256: pins.backendLicenseSha256,
        },
        {
          path: join(canonicalSourceRoot, "deploy/linux/WORKERD-LICENSE"),
          output: "licenses/WORKERD-LICENSE",
          sha256: pins.workerdLicenseSha256,
        },
      ],
      nativeModules,
    });
    assert.ok(Object.hasOwn(builtComplete.files, "application.mjs"));
    assert.ok(Object.hasOwn(builtComplete.files, "full-launch.mjs"));
    assert.ok(
      Object.hasOwn(builtComplete.files, "source/deploy/linux/web2-live-release.ts"),
    );

    // 4. TLS cert, 0600 secret files, signed bootstrap release, and fake Docker binary for binder.
    const tlsKeyFile = join(tlsDir, "server.key");
    const tlsCertFile = join(tlsDir, "server.crt");
    await execFileAsync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      tlsKeyFile,
      "-out",
      tlsCertFile,
      "-days",
      "1",
      "-subj",
      `/CN=${originHost}`,
      "-addext",
      `subjectAltName=DNS:${originHost},IP:127.0.0.1`,
    ]);
    const tlsCa = await readFile(tlsCertFile);

    const readbackKeyFile = join(privateRuntimeDirectory, "readback.key");
    const publisherKeyFile = join(secretsDir, "publisher.key");
    const feedKeyFile = join(secretsDir, "live-feed.key");
    const probePlanFile = join(secretsDir, "probe-plan.json");
    await writeFile(readbackKeyFile, shaHex("readback-key"), { mode: 0o600 });
    await writeFile(publisherKeyFile, "0x" + "5".padStart(64, "0") + "\n", {
      mode: 0o600,
    });
    await writeFile(feedKeyFile, `${FEED_PRIVATE_KEY}\n`, { mode: 0o600 });
    await writeFile(probePlanFile, JSON.stringify({ probes: [] }), {
      mode: 0o600,
    });

    const { publicKey: releasePub, privateKey: releasePriv } =
      generateKeyPairSync("ed25519");
    const releaseTrust: TrustAnchor = {
      keyId: shaHex(releasePub.export({ format: "der", type: "spki" })),
      spki: releasePub
        .export({ format: "der", type: "spki" })
        .toString("base64"),
    };
    const releasePkcs8 = releasePriv.export({ format: "der", type: "pkcs8" });
    const bootstrapBody: Web2BootstrapRelease = {
      schema: "pirate.linux-web2-bootstrap-release/1",
      sourceHead: "a".repeat(40),
      sourceTree: "b".repeat(40),
      root: releaseRoot,
      sourceRoot: join(releaseRoot, "source"),
      execution: builtComplete.execution,
      files: builtComplete.files,
      sourceHashes: builtComplete.sourceHashes,
      artifactDigest: "0x" + canonicalDigest(builtComplete.files),
      sourceDigest: "0x" + canonicalDigest(builtComplete.sourceHashes),
      imageId: "sha256:" + "c".repeat(64),
    };
    const signedBootstrap = signRecord(bootstrapBody, releaseTrust, releasePkcs8);

    const daemonId = "offline-live-launcher-daemon";
    const dockerSocketPath = join(privateRuntimeDirectory, "docker.sock");
    const dockerSocketServer = createNetServer();
    await new Promise<void>((resolve, reject) => {
      dockerSocketServer.once("error", reject);
      dockerSocketServer.listen(dockerSocketPath, () => resolve());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve) =>
          dockerSocketServer.close(() => resolve()),
        ),
    );
    const fakeDockerPath = join(sandbox, "fake-docker.mjs");
    await writeFile(
      fakeDockerPath,
      `#!${process.execPath}
import { hostname } from "node:os";
const args = process.argv.slice(2);
let i = 0;
while (i < args.length && (args[i] === "--host" || args[i] === "--config")) i += 2;
const cmd = args.slice(i);
if (cmd[0] === "info") {
  process.stdout.write(JSON.stringify({
    ID: ${JSON.stringify(daemonId)},
    Name: hostname(),
    OSType: "linux",
    Architecture: "x86_64",
    ServerVersion: "27.0.0-fixture",
    KernelVersion: "6.8.0-fixture",
    Driver: "overlay2",
    CgroupVersion: "2",
  }));
} else if (cmd[0] === "container" && cmd[1] === "ls") {
  process.stdout.write("");
} else {
  process.exit(1);
}
`,
      { mode: 0o700 },
    );
    const fakeDockerResolved = await realpath(fakeDockerPath);
    const fakeDockerSha256 = await shaFile(fakeDockerResolved);
    const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
    const hostFingerprint = canonicalDigest({
      machineId,
      daemonId,
      installationId,
      stateRoot: stateBase,
    });

    const deployment = {
      schema: "pirate.community-deployment/2" as const,
      origin,
      name: input.config.app.label,
      planId: hashText("live-launcher-plan").slice(2),
      postingPeriod: "live-launcher-period",
      rpcUrl: "https://rpc.fixture.test",
      ipfsGateways: ["https://ipfs.fixture.test"],
      managedOrigin: "https://managed.fixture.test",
      directoryProfile: web2ProfileDocument(input.profile),
      posts: hosted.posts,
      freshness: { maxSafeBlockAgeSeconds: "3600" },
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
        communityId,
        installationId,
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

    const fixtureRoutes = [
      {
        origin: "https://rpc.fixture.test",
        upstream: `http://${fixturePeer}:${fixturePort}/fixture/rpc`,
      },
      {
        origin: "https://ipfs.fixture.test",
        upstream: `http://${fixturePeer}:${fixturePort}/fixture/ipfs`,
      },
      {
        origin: "https://swarm-node.fixture.test",
        upstream: `http://${fixturePeer}:${fixturePort}/fixture/swarm-node`,
      },
    ];
    const fixtureFetch: typeof fetch = (reqInput, init) => {
      const req = new Request(reqInput, init);
      const u = new URL(req.url);
      const route = fixtureRoutes.find((r) => r.origin === u.origin);
      assert.ok(route, `unexpected fixture fetch origin: ${u.origin}`);
      return fetch(new Request(route.upstream + u.pathname + u.search, req), {
        redirect: "manual",
      });
    };
    const binderClient = createPublicClient({
      chain: { ...foundry, id: 6343 },
      transport: http(deployment.rpcUrl, { retryCount: 0, fetchFn: fixtureFetch }),
      cacheTime: 0,
    });
    const {
      communityId: _cid,
      communityKey: _ckey,
      installationId: _iid,
      ...directoryDeployment
    } = deployment.directoryProfile;
    const binderChain = {
      client: binderClient,
      send: communityIpfsTransport(deployment, fixtureFetch),
      now: () => BigInt(Math.floor(Date.now() / 1000)),
      maxSafeBlockAgeSeconds: 3600n,
      deployment: directoryDeployment,
      registrar: hosted.policy.registrar,
      registrarRevision: BigInt(hosted.policy.registrarRevision),
    };

    const listenPort = await reservePort("127.0.0.1");
    const dummyDigest = "e".repeat(64);
    const makeBindingPolicy = async (
      bindingDir: string,
      admissionFile: string,
      live?: Web2LivePolicySelection,
      stateDirs: {
        database: string;
        objects: string;
        jobs: string;
        scheduler: string;
        readiness: string;
      } = dirs,
    ): Promise<Web2RuntimeBindingPolicy> => ({
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: bootstrapBody.artifactDigest,
      bootstrapSourceDigest: bootstrapBody.sourceDigest,
      installationId,
      generation: 1,
      issuedAt: Date.now() - 60_000,
      expiresAt: Date.now() + 86_400_000,
      origin,
      hostFingerprint,
      graph: {
        installationId,
        durableScope,
        releaseRoot,
        schemaPath: join(releaseRoot, "workerd.capnp"),
        stateRoots: {
          configuration: bindingDir,
          database: stateDirs.database,
          objects: stateDirs.objects,
          jobs: stateDirs.jobs,
          scheduler: stateDirs.scheduler,
          readiness: stateDirs.readiness,
        },
        socket: join(privateRuntimeDirectory, "control.sock"),
        applicationBindings: [
          { name: "APPLICATION_PROFILE_HASH", text: "0x" + "1".repeat(64) },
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
        queueConfiguration: {
          version: 1,
          scope: durableScope,
          name: "community-jobs",
          batchSize: 1,
          maxAttempts: 3,
          leaseMs: 30_000,
          retryDelaySeconds: 5,
          defaultDelaySeconds: 0,
          maxEntries: 1000,
          maxBytes: 1_048_576,
        },
        maintenanceConfiguration: {
          version: 1,
          scope: durableScope,
          name: "community-maintenance",
          intervalSeconds: 60,
          retryDelaySeconds: 15,
          leaseMs: 30_000,
        },
        allowedOrigins: [
          origin,
          "https://rpc.fixture.test",
          "https://ipfs.fixture.test",
          "https://swarm-node.fixture.test",
        ],
        secretBindings: [
          { name: "COMMUNITY_PUBLISHER_PRIVATE_KEY", path: publisherKeyFile },
        ],
        listenAddress: `127.0.0.1:${listenPort}`,
        tls: { keyFile: tlsKeyFile, certificateFile: tlsCertFile },
        migrationPlanFile: join(releaseRoot, "migration-plan.json"),
        probePlanFile,
        readbackKeyFile,
        fixtureTransport: {
          schema: "pirate.linux-local-fixture-transport/1",
          peer: fixturePeer,
          routes: fixtureRoutes,
        },
      },
      ...(live ? { live } : {}),
      target: {
        installationId,
        daemonId,
        docker: fakeDockerResolved,
        dockerSha256: fakeDockerSha256,
        socket: await realpath(dockerSocketPath),
        dockerConfig: dockerConfigDir,
        stateRoot: stateBase,
        maintenanceDirectory: maintenanceDir,
        resourceDirectory: resourcesDir,
        outputDirectory: rawOutputDir,
        cwd: sandbox,
        environment: { HOME: process.env.HOME },
        hostWriters: [],
        allowedReadOnlyRoots: [releaseRoot],
        allowedWritableRoots: [stateBase, bindingDir],
        containers: [
          {
            key: "community",
            name: "pirate-web2-community",
            imageId: bootstrapBody.imageId,
            configurationDigest: dummyDigest,
            ingress: true,
            user: "1000:1000",
            argv: [
              process.execPath,
              join(releaseRoot, "full-launch.mjs"),
              join(bindingDir, "web2-launch.json"),
            ],
            roles: [
              "application",
              "database",
              "objects",
              "jobs",
              "scheduler",
              "assets",
            ],
            network: "pirate-offline",
            mounts: [
              { source: releaseRoot, target: "/opt/pirate/release", readOnly: true },
              { source: stateBase, target: "/var/lib/pirate", readOnly: false },
            ],
            ports: [{ ip: "127.0.0.1", host: listenPort, container: listenPort }],
          },
        ],
      },
      ingress: {
        schema: "pirate.linux-public-ingress/1",
        origin,
        upstream: `https://127.0.0.1:${listenPort}`,
        upstreamServerName: originHost,
        upstreamCaFile: tlsCertFile,
        upstreamCaSha256: await shaFile(tlsCertFile),
        executable: "/usr/bin/caddy",
        executableSha256: dummyDigest,
        configurationFile: join(sandbox, "Caddyfile"),
        dataDirectory: join(sandbox, "caddy"),
        httpPort: 80,
        httpsPort: 443,
        tls: { kind: "local-fixture-ca" },
      },
      currentAdmissionFile: admissionFile,
      bindingDirectory: bindingDir,
      nativeRuntimeDirectory: privateRuntimeDirectory,
    });

    // Binder refuses loopback HTTP and incomplete Live policies before signing.
    const badPolicyDir = join(sandbox, "bad-policy");
    await mkdir(badPolicyDir, { recursive: true, mode: 0o700 });
    const loopbackPolicy = await makeBindingPolicy(
      badPolicyDir,
      join(badPolicyDir, "web2-host-admission.json"),
      {
        schema: "pirate.web2-live-policy/1",
        enabled: true,
        hostWallet: designatedHost.address,
        swarmNodeUrl: "http://127.0.0.1:1633",
        swarmGatewayUrl: "https://swarm-gateway.fixture.test",
        postageBatchId: POSTAGE_BATCH_ID,
        feedKeyFile,
      },
    );
    await assert.rejects(
      () =>
        createWeb2RuntimeBinder(
          {
            bootstrap: signedBootstrap,
            trust: releaseTrust,
            policy: signRecord(loopbackPolicy, releaseTrust, releasePkcs8),
            lease,
            chain: binderChain,
            now: () => Date.now(),
            signRelease: async (body) => signRecord(body, releaseTrust, releasePkcs8),
            signApplicationRelease: async (body) =>
              signRecord(body, releaseTrust, releasePkcs8),
            signAdmission: async (body) => signRecord(body, releaseTrust, releasePkcs8),
            signProfile: async (body) => signRecord(body, releaseTrust, releasePkcs8),
          },
          wizardDir,
        ),
      /web2_live_swarm_node_url_invalid/,
    );

    const bindAndWriteLaunchConfig = async (
      bindingDir: string,
      live?: Web2LivePolicySelection,
      stateDirs?: {
        database: string;
        objects: string;
        jobs: string;
        scheduler: string;
        readiness: string;
      },
    ) => {
      const admissionFile = join(bindingDir, "web2-host-admission.json");
      const policy = await makeBindingPolicy(
        bindingDir,
        admissionFile,
        live,
        stateDirs,
      );
      const signedPolicy = signRecord(policy, releaseTrust, releasePkcs8);
      const binder = await createWeb2RuntimeBinder(
        {
          bootstrap: signedBootstrap,
          trust: releaseTrust,
          policy: signedPolicy,
          lease,
          chain: binderChain,
          now: () => Date.now(),
          signRelease: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signApplicationRelease: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signAdmission: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
          signProfile: async (body) =>
            signRecord(body, releaseTrust, releasePkcs8),
        },
        wizardDir,
      );
      const hostInputs = await binder.bind(draft);
      const targetDigest = web2TargetDigest(
        policy.target,
        policy.ingress,
        policy.nativeRuntimeDirectory,
      );
      const installPlan: Web2InstallPlan = {
        schema: "pirate.linux-web2-install-plan/1",
        installationId,
        planId: "web2-" + draft.enrollment.enrollmentId.slice(2),
        generation: 1,
        durableScope,
        hostFingerprint,
        releaseArtifactDigest: hostInputs.release.body.artifactDigest,
        releaseSourceDigest: hostInputs.release.body.sourceDigest,
        targetDigest,
        draft,
        enrollment: {
          schema: "pirate.linux-web2-enrollment-evidence/1",
          transactionHash: registrationTxHash,
          registrationBlock: String(regReceipt.blockNumber),
          registrationBlockHash: regReceipt.blockHash,
          safeBlock: String(regReceipt.blockNumber),
          safeBlockHash: regReceipt.blockHash,
          observedAt: String(hosted.state.clock),
          configurationRevision: input.config.configurationRevision,
          configurationSha256: hashText(canonical(draft.configuration)),
        },
        registrationAuthority: {
          registrar: hosted.policy.registrar,
          registrarRevision: String(hosted.policy.registrarRevision),
          maxSafeBlockAgeSeconds: "3600",
        },
      };
      const signedOriginal = signRecord(installPlan, releaseTrust, releasePkcs8);
      await writeFile(
        join(bindingDir, "web2-original.json"),
        JSON.stringify(signedOriginal) + "\n",
        { mode: 0o600 },
      );
      const launchConfig: Web2LaunchConfiguration = {
        schema: "pirate.linux-web2-launch/1",
        release: hostInputs.release,
        applicationRelease: hostInputs.applicationRelease,
        trust: releaseTrust,
        currentAdmissionFile: admissionFile,
        minimumGeneration: 1,
        privateRuntimeDirectory,
        maintenanceDirectory: maintenanceDir,
      };
      const launchConfigPath = join(bindingDir, "web2-launch.json");
      await writeFile(launchConfigPath, JSON.stringify(launchConfig) + "\n", {
        mode: 0o600,
      });
      return { signedPolicy, launchConfigPath, hostInputs };
    };

    const spawnLauncher = (launchConfigPath: string, label: string) => {
      const output: string[] = [];
      const child = spawn(
        process.execPath,
        [join(releaseRoot, "full-launch.mjs"), launchConfigPath],
        {
          cwd: releaseRoot,
          env: {
            PATH: "/usr/bin:/bin",
            HOME: process.env.HOME,
            TZ: "UTC",
            TMPDIR: tmpdir(),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stdout?.on("data", (d) => output.push(String(d)));
      child.stderr?.on("data", (d) => output.push(String(d)));
      const exited = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      const stop = async () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
        }
        const res = await Promise.race([
          exited,
          new Promise<null>((r) => setTimeout(() => r(null), 20_000)),
        ]);
        if (!res) {
          child.kill("SIGKILL");
          return exited;
        }
        return res;
      };
      return {
        child,
        exited,
        stop,
        logs: () => output.join(""),
        label,
      };
    };

    const waitLauncherHttpsReady = async (
      launcher: ReturnType<typeof spawnLauncher>,
    ) => {
      await waitForCondition(
        async () => {
          if (launcher.child.exitCode !== null) {
            throw new Error(
              `launcher(${launcher.label}) exited early with ${launcher.child.exitCode}:\n${launcher.logs()}`,
            );
          }
          try {
            const res = await httpsCall({
              port: listenPort,
              ca: tlsCa,
              serverName: originHost,
              host: originHost,
              path: "/api/feed",
              method: "GET",
            });
            return res.status === 200;
          } catch {
            return false;
          }
        },
        30_000,
        `launcher_ready_${launcher.label}`,
      );
    };

    const signIn = async (account: ReturnType<typeof privateKeyToAccount>) => {
      const challengeRes = await httpsCall({
        port: listenPort,
        ca: tlsCa,
        serverName: originHost,
        host: originHost,
        path: "/api/auth/challenge",
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ address: account.address }),
      });
      assert.equal(
        challengeRes.status,
        200,
        `challenge failed: ${challengeRes.body.toString("utf8")}`,
      );
      const { id, message } = JSON.parse(
        challengeRes.body.toString("utf8"),
      ) as { id: string; message: string };
      const signature = await account.signMessage({ message });
      const verifyRes = await httpsCall({
        port: listenPort,
        ca: tlsCa,
        serverName: originHost,
        host: originHost,
        path: "/api/auth/verify",
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id, signature }),
      });
      assert.equal(
        verifyRes.status,
        200,
        `verify failed: ${verifyRes.body.toString("utf8")}`,
      );
      const cookie = cookiePairFromSetCookie(verifyRes.headers["set-cookie"]);
      const sessionRes = await httpsCall({
        port: listenPort,
        ca: tlsCa,
        serverName: originHost,
        host: originHost,
        path: "/api/session",
        method: "GET",
        headers: { cookie },
      });
      assert.equal(sessionRes.status, 200);
      const session = JSON.parse(sessionRes.body.toString("utf8")) as {
        authenticated: boolean;
        csrf: string;
        liveHost: boolean;
      };
      return { cookie, session };
    };

    // 5. PART A — DISABLED/UNCONFIGURED LIVE INSTALL via normal full-launch.mjs:
    const disabledBound = await bindAndWriteLaunchConfig(
      disabledPlanDir,
      { schema: "pirate.web2-live-policy/1", enabled: false },
      disabledDirs,
    );
    assert.equal(
      disabledBound.hostInputs.release.body.graph.applicationBindings.some((b) =>
        b.name.startsWith("LIVE_"),
      ),
      false,
    );
    const disabledLauncher = spawnLauncher(
      disabledBound.launchConfigPath,
      "disabled",
    );
    cleanups.push(async () => {
      await disabledLauncher.stop();
    });
    await waitLauncherHttpsReady(disabledLauncher);

    const disabledHome = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/",
      method: "GET",
    });
    assert.equal(disabledHome.status, 200);
    assert.equal(
      String(disabledHome.headers["content-security-policy"] ?? "").includes(
        "swarm-gateway.fixture.test",
      ),
      false,
    );

    const disabledHostAuth = await signIn(designatedHost);
    assert.equal(disabledHostAuth.session.liveHost, false);
    const disabledSetup = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/live/setup",
      method: "POST",
      headers: {
        origin,
        cookie: disabledHostAuth.cookie,
        "x-csrf-token": disabledHostAuth.session.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Should fail when disabled", requestId: "req-live-disabled-0001" }),
    });
    assert.equal(disabledSetup.status, 403);
    assert.equal(
      (JSON.parse(disabledSetup.body.toString("utf8")) as { error: string }).error,
      "live_unavailable",
    );
    const disabledExit = await disabledLauncher.stop();
    assert.equal(disabledExit.code, 0, `disabled launcher exit: ${disabledLauncher.logs()}`);

    // 6. PART B — ENABLED LIVE INSTALL: secret custody refusal at launcher startup, then full journey.
    const enabledBound = await bindAndWriteLaunchConfig(
      planDir,
      {
        schema: "pirate.web2-live-policy/1",
        enabled: true,
        hostWallet: designatedHost.address,
        swarmNodeUrl: "https://swarm-node.fixture.test",
        swarmGatewayUrl: "https://swarm-gateway.fixture.test",
        postageBatchId: POSTAGE_BATCH_ID,
        feedKeyFile,
      },
      dirs,
    );

    // 6a. World-readable feed key file is refused by full-launch.mjs before serving.
    await chmod(feedKeyFile, 0o644);
    const badPermLauncher = spawnLauncher(enabledBound.launchConfigPath, "bad-perm");
    const badPermExit = await badPermLauncher.exited;
    assert.notEqual(badPermExit.code, 0);
    assert.equal(badPermLauncher.logs().includes(FEED_PRIVATE_KEY), false);
    await chmod(feedKeyFile, 0o600);

    // 6b. All-zero feed key is refused by full-launch.mjs without leaking key bytes.
    await writeFile(feedKeyFile, `${"00".repeat(32)}\n`, { mode: 0o600 });
    const zeroKeyLauncher = spawnLauncher(enabledBound.launchConfigPath, "zero-key");
    const zeroKeyExit = await zeroKeyLauncher.exited;
    assert.notEqual(zeroKeyExit.code, 0);
    assert.match(zeroKeyLauncher.logs(), /web2_live_feed_key_invalid/);
    const failures = zeroKeyLauncher.logs().split("\n")
      .filter((line) => line.includes('"web2-launch-failed"'));
    assert.equal(failures.length, 1);
    assert.partialDeepStrictEqual(JSON.parse(failures[0]!), {
      phase: "preflight",
      step: "live-custody",
      error: "web2_live_feed_key_invalid",
    });
    assert.equal(zeroKeyLauncher.logs().includes("00".repeat(32)), false);
    await writeFile(feedKeyFile, `${FEED_PRIVATE_KEY}\n`, { mode: 0o600 });

    // 6c. Healthy start via normal full-launch.mjs.
    const liveLauncher = spawnLauncher(enabledBound.launchConfigPath, "live");
    cleanups.push(async () => {
      await liveLauncher.stop();
    });
    await waitLauncherHttpsReady(liveLauncher);

    const liveHome = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/",
      method: "GET",
    });
    assert.equal(liveHome.status, 200);
    const liveCsp = String(liveHome.headers["content-security-policy"] ?? "");
    assert.match(liveCsp, /media-src[^;]*https:\/\/swarm-gateway\.fixture\.test/);
    assert.match(liveCsp, /connect-src[^;]*https:\/\/swarm-gateway\.fixture\.test/);

    // Non-designated wallet cannot host Live.
    const otherAuth = await signIn(otherMember);
    assert.equal(otherAuth.session.liveHost, false);
    const otherSetup = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/live/setup",
      method: "POST",
      headers: {
        origin,
        cookie: otherAuth.cookie,
        "x-csrf-token": otherAuth.session.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Non-host attempt", requestId: "req-live-nonhost-0001" }),
    });
    assert.equal(otherSetup.status, 403);
    assert.equal(
      (JSON.parse(otherSetup.body.toString("utf8")) as { error: string }).error,
      "live_host_only",
    );

    // Designated host signs in, sets up, and goes live.
    const hostAuth = await signIn(designatedHost);
    assert.equal(hostAuth.session.liveHost, true);

    const setupRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: "/api/live/setup",
      method: "POST",
      headers: {
        origin,
        cookie: hostAuth.cookie,
        "x-csrf-token": hostAuth.session.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Packaged offline live test", requestId: "req-live-packaged-0001" }),
    });
    assert.ok(
      setupRes.status === 200 || setupRes.status === 201,
      `setup failed (${setupRes.status}): ${setupRes.body.toString("utf8")}`,
    );
    const { setup } = JSON.parse(setupRes.body.toString("utf8")) as {
      setup: { id: string };
    };

    const capture = crypto.randomUUID();
    const goLiveRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: `/api/live/setup/${setup.id}/go-live`,
      method: "POST",
      headers: {
        origin,
        cookie: hostAuth.cookie,
        "x-csrf-token": hostAuth.session.csrf,
        "x-live-capture": capture,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.ok(
      goLiveRes.status === 200 || goLiveRes.status === 201,
      `go-live failed (${goLiveRes.status}): ${goLiveRes.body.toString("utf8")}`,
    );
    const { broadcast } = JSON.parse(
      goLiveRes.body.toString("utf8"),
    ) as {
      broadcast: {
        id: string;
        postId: string;
        slug: string;
        postPath: string;
        state: string;
        mediaTransport: string;
      };
    };
    assert.equal(broadcast.state, "live");
    assert.equal(broadcast.mediaTransport, "swarm");
    assert.match(broadcast.postPath, /^\/posts\/[a-z0-9-]+\/$/);

    const putMedia = async (name: string, body: Buffer, contentType: string) => {
      const res = await httpsCall({
        port: listenPort,
        ca: tlsCa,
        serverName: originHost,
        host: originHost,
        path: `/api/live/broadcast/${broadcast.id}/file/${name}`,
        method: "PUT",
        headers: {
          origin,
          cookie: hostAuth.cookie,
          "x-csrf-token": hostAuth.session.csrf,
          "x-live-capture": capture,
          "content-type": contentType,
          "content-length": String(body.byteLength),
        },
        body,
      });
      assert.equal(
        res.status,
        201,
        `PUT ${name} failed (${res.status}): ${res.body.toString("utf8")}`,
      );
    };

    const initBytes = Buffer.from("ftypiso6init-media-bytes");
    const seg1Bytes = Buffer.from("moofmdat-segment-1-bytes");
    const seg2Bytes = Buffer.from("moofmdat-segment-2-bytes");
    const livePlaylist = [
      "#EXTM3U",
      "#EXT-X-VERSION:7",
      "#EXT-X-TARGETDURATION:2",
      "#EXT-X-MEDIA-SEQUENCE:0",
      '#EXT-X-MAP:URI="init.m4s"',
      "#EXTINF:2.0,",
      "segment-1.m4s",
      "",
    ].join("\n");

    await putMedia("init.m4s", initBytes, "video/mp4");
    await putMedia("segment-1.m4s", seg1Bytes, "video/mp4");
    await putMedia(
      "live.m3u8",
      Buffer.from(livePlaylist, "utf8"),
      "application/vnd.apple.mpegurl",
    );

    // Poll host status (which runs admitIfPlayable) until Swarm feed confirms & public feed admits.
    let publicLivePost:
      | {
          postId: string;
          slug: string;
          postUrl: string;
          state: string;
          title: string;
        }
      | undefined;
    let hostPublication:
      | {
          mode: string;
          playback?: string;
          feedOwner?: string;
          feedTopic?: string;
        }
      | undefined;
    await waitForCondition(
      async () => {
        const statusRes = await httpsCall({
          port: listenPort,
          ca: tlsCa,
          serverName: originHost,
          host: originHost,
          path: `/api/live/broadcast/${broadcast.id}`,
          method: "GET",
          headers: { cookie: hostAuth.cookie },
        });
        if (statusRes.status === 200) {
          const parsed = JSON.parse(statusRes.body.toString("utf8")) as {
            broadcast: { publication?: typeof hostPublication };
          };
          hostPublication = parsed.broadcast.publication;
        }
        const feedRes = await httpsCall({
          port: listenPort,
          ca: tlsCa,
          serverName: originHost,
          host: originHost,
          path: "/api/feed",
          method: "GET",
        });
        if (feedRes.status !== 200) return false;
        const feed = JSON.parse(feedRes.body.toString("utf8")) as {
          livePosts?: Array<{
            postId: string;
            slug: string;
            postUrl: string;
            state: string;
            title: string;
          }>;
        };
        publicLivePost = feed.livePosts?.find((p) => p.slug === broadcast.slug);
        return Boolean(publicLivePost && publicLivePost.state === "live");
      },
      25_000,
      "public_live_feed_admission",
    );
    assert.equal(publicLivePost!.postUrl, broadcast.postPath);
    assert.equal(publicLivePost!.postId, broadcast.postId);

    // Signed-out viewer opens the post URL and reads the public live broadcast + Swarm playlist/media.
    const postPageRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: broadcast.postPath,
      method: "GET",
      headers: { accept: "text/html" },
    });
    assert.equal(postPageRes.status, 200);
    assert.match(postPageRes.body.toString("utf8"), /Live Launcher Release/);

    const watchMetaRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: `/api/public/live-post/${broadcast.slug}`,
      method: "GET",
    });
    assert.equal(watchMetaRes.status, 200);
    assert.match(String(watchMetaRes.headers["server-timing"]), /\blive_configuration;dur=[0-9.]+/);
    assert.match(String(watchMetaRes.headers["server-timing"]), /\blive_request;dur=[0-9.]+/);
    const watchMeta = JSON.parse(watchMetaRes.body.toString("utf8")) as {
      broadcast: {
        state: string;
        postId: string;
        postPath: string;
        playlistPath: string;
      };
    };
    assert.equal(watchMeta.broadcast.state, "live");
    assert.equal(watchMeta.broadcast.postPath, broadcast.postPath);
    assert.ok(!Object.hasOwn(watchMeta, "chat"), "ordinary metadata does not opt into chat");
    assert.equal(hostPublication?.mode, "swarm");
    assert.equal(hostPublication?.playback, "direct-gateway");
    assert.match(hostPublication?.feedOwner ?? "", /^[0-9a-f]{40}$/i);
    assert.match(hostPublication?.feedTopic ?? "", /^[0-9a-f]{64}$/i);

    const livePlaylistRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: `/api/public/live/${watchMeta.broadcast.postId}/${watchMeta.broadcast.playlistPath}`,
      method: "GET",
    });
    assert.equal(livePlaylistRes.status, 200);
    assert.match(String(livePlaylistRes.headers["server-timing"]), /\blive_configuration;dur=[0-9.]+/);
    assert.match(String(livePlaylistRes.headers["server-timing"]), /\blive_request;dur=[0-9.]+/);
    const publishedLiveM3u8 = livePlaylistRes.body.toString("utf8");
    assert.match(
      publishedLiveM3u8,
      /#EXT-X-MAP:URI="https:\/\/swarm-gateway\.fixture\.test\/bzz\/[0-9a-f]{64}\/"/,
    );
    const liveMediaRefs = [
      ...publishedLiveM3u8.matchAll(
        /https:\/\/swarm-gateway\.fixture\.test\/bzz\/([0-9a-f]{64})\//g,
      ),
    ].map((m) => m[1]!);
    assert.equal(liveMediaRefs.length, 2);
    assert.deepEqual(swarmUploads.get(liveMediaRefs[0]!), initBytes);
    assert.deepEqual(swarmUploads.get(liveMediaRefs[1]!), seg1Bytes);

    // Reach the packaged application through the ordinary TLS entry every time.
    // A sender's echo alone cannot show that the wrapped DB binding shares a room.
    const sockets = new Set<Socket>();
    const site = { port: listenPort, ca: tlsCa, serverName: originHost, host: originHost, freshConnections: sockets };
    const readers = { host: hostAuth, guest: undefined, member: otherAuth };
    type Role = keyof typeof readers;
    const roles = ["host", "guest", "member"] as const;
    let requests = 0;
    const readChat = async (role: Role, cursor: string, state = "live") => {
      const auth = readers[role];
      requests++;
      const response = await httpsCall({
        ...site,
        path: role === "guest" ? `/api/public/live-post/${broadcast.slug}` : `/api/public/live/${broadcast.postId}`,
        headers: { [CHAT_HEADER]: cursor, ...(auth ? { cookie: auth.cookie } : {}) },
      });
      assert.equal(response.status, 200, `${role} metadata returned ${response.status}`);
      const result = JSON.parse(response.body.toString("utf8")) as {
        broadcast: { postId: string; state: string }; chat?: LiveChatUpdate;
      };
      assert.ok(result.broadcast.postId === broadcast.postId, `${role} read another post`);
      assert.equal(result.broadcast.state, state);
      return result.chat;
    };
    const postChat = async (role: Role, cursor: string, requestId: string = crypto.randomUUID()) => {
      const auth = readers[role];
      requests++;
      return httpsCall({
        ...site, path: `/api/live-chat/${broadcast.postId}`, method: "POST",
        headers: {
          origin, "content-type": "application/json", [CHAT_HEADER]: cursor,
          ...(auth ? { cookie: auth.cookie, "x-csrf-token": auth.session.csrf } : {}),
        },
        body: JSON.stringify({ requestId, text: `From the ${role}` }),
      });
    };
    const send = async (role: "host" | "member", cursor: string, requestId: string) => {
      const response = await postChat(role, cursor, requestId);
      assert.equal(response.status, 200, `${role} Send returned ${response.status}`);
      const result = JSON.parse(response.body.toString("utf8")) as { message: LiveChatMessage; chat: LiveChatUpdate };
      assert.ok(result.message.id && result.message.authorId, `${role} missing identity`);
      assert.equal(result.message.isHost, role === "host");
      assert.equal(result.message.text, `From the ${role}`);
      return result;
    };
    // Keep any disagreement through End. Report only roles and failed comparisons.
    const disagreements: string[] = [];
    const checkWindow = (label: string, update: LiveChatUpdate | undefined, cursor: string,
      reset: boolean, expected: LiveChatMessage[]) => {
      if (!update) return void disagreements.push(label + " missing chat");
      if (update.cursor !== cursor) disagreements.push(label + " cursor");
      if (update.reset !== reset) disagreements.push(label + " reset");
      if (update.messages.length !== expected.length || expected.some((m, i) => {
        const seen = update.messages[i]!;
        return seen.id !== m.id || seen.authorId !== m.authorId || seen.isHost !== m.isHost || seen.text !== m.text;
      })) disagreements.push(label + " ordered messages");
    };
    const checkReaders = async (label: string, from: string, to: string, reset: boolean, expected: LiveChatMessage[]) => {
      await Promise.all(roles.map(async role => {
        checkWindow(`${label} ${role}`, await readChat(role, from), to, reset, expected);
      }));
    };
    assert.equal((await postChat("guest", "start")).status, 401);
    await checkReaders("empty", "start", "start", true, []);
    const hostSend = await send("host", "start", crypto.randomUUID());
    const h = hostSend.message, c1 = hostSend.chat.cursor;
    assert.ok(c1 && c1 !== "start", "host cursor did not advance");
    checkWindow("host echo", hostSend.chat, c1, true, [h]);
    await checkReaders("first", "start", c1, true, [h]);
    const memberRequest = crypto.randomUUID();
    const memberSend = await send("member", c1, memberRequest);
    const m = memberSend.message, c2 = memberSend.chat.cursor;
    assert.ok(m.id !== h.id && m.authorId !== h.authorId, "two distinct messages and authors");
    assert.ok(c2 && c2 !== c1 && c2 !== "start", "member cursor did not advance");
    checkWindow("member echo", memberSend.chat, c2, false, [m]);
    await checkReaders("delta", c1, c2, false, [m]);
    const retry = await send("member", c2, memberRequest);
    if (retry.message.id !== m.id) disagreements.push("manual retry changed ID");
    checkWindow("retry", retry.chat, c2, false, []);
    await checkReaders("fresh", "start", c2, true, [h, m]);
    await checkReaders("current", c2, c2, false, []);

    // Host uploads segment-2 while Swarm holds its /bzz acknowledgement so a separate
    // status request on workerd proves durable activeUploads=1 across requests.
    const closingPlaylist = [
      "#EXTM3U",
      "#EXT-X-VERSION:7",
      "#EXT-X-TARGETDURATION:2",
      "#EXT-X-MEDIA-SEQUENCE:0",
      '#EXT-X-MAP:URI="init.m4s"',
      "#EXTINF:2.0,",
      "segment-1.m4s",
      "#EXTINF:2.0,",
      "segment-2.m4s",
      "#EXT-X-ENDLIST",
      "",
    ].join("\n");
    const uploadHeldPromise = new Promise<void>((resolve) => {
      notifyUploadHeld = resolve;
    });
    heldUploadGate = new Promise<void>((resolve) => {
      releaseHeldUpload = resolve;
    });
    holdUploadName = "segment-2.m4s";
    await putMedia("segment-2.m4s", seg2Bytes, "video/mp4");
    await Promise.race([
      uploadHeldPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout_waiting_for_held_upload")), 15_000),
      ),
    ]);
    const heldStatusRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: `/api/live/broadcast/${broadcast.id}`,
      method: "GET",
      headers: { cookie: hostAuth.cookie },
    });
    assert.equal(heldStatusRes.status, 200);
    const heldStatus = JSON.parse(heldStatusRes.body.toString("utf8")) as {
      broadcast: {
        publication?: {
          pendingFiles: number;
          activeUploads: number;
        };
      };
    };
    assert.equal(heldStatus.broadcast.publication?.activeUploads, 1);
    assert.equal(heldStatus.broadcast.publication?.pendingFiles, 0);
    releaseHeldUpload!();

    await putMedia(
      "live.m3u8",
      Buffer.from(closingPlaylist, "utf8"),
      "application/vnd.apple.mpegurl",
    );

    const endRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: `/api/live/broadcast/${broadcast.id}/end`,
      method: "POST",
      headers: {
        origin,
        cookie: hostAuth.cookie,
        "x-csrf-token": hostAuth.session.csrf,
        "x-live-capture": capture,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    assert.equal(
      endRes.status,
      200,
      `end broadcast failed: ${endRes.body.toString("utf8")}`,
    );

    for (const role of roles) {
      assert.ok(await readChat(role, c2, "ended") === undefined, `${role} still sees chat after End`);
    }
    assert.equal((await postChat("member", c2)).status, 404);
    assert.equal(sockets.size, requests, "a chat request reused a TLS connection");
    t.diagnostic(`Live chat fixture ${enabledBound.hostInputs.release.body.artifactDigest} used ${sockets.size} fresh TLS connections.`);
    assert.deepEqual(disagreements, [], "the packaged application must share one chat window");
    t.diagnostic("Host, guest and member agreed on H then M, C1 then C2, one retry ID and End.");

    // Signed-out viewer reloads the SAME post URL and verifies replay.
    const replayPageRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: broadcast.postPath,
      method: "GET",
      headers: { accept: "text/html" },
    });
    assert.equal(replayPageRes.status, 200);

    const replayMetaRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: `/api/public/live-post/${broadcast.slug}`,
      method: "GET",
    });
    assert.equal(replayMetaRes.status, 200);
    const replayMeta = JSON.parse(replayMetaRes.body.toString("utf8")) as {
      broadcast: {
        state: string;
        postPath: string;
        playlistPath: string;
        endedAtMs?: number;
      };
    };
    assert.equal(replayMeta.broadcast.state, "ended");
    assert.equal(replayMeta.broadcast.postPath, broadcast.postPath);
    assert.ok(replayMeta.broadcast.endedAtMs);

    const replayPlaylistRes = await httpsCall({
      port: listenPort,
      ca: tlsCa,
      serverName: originHost,
      host: originHost,
      path: `/api/public/live/${watchMeta.broadcast.postId}/${replayMeta.broadcast.playlistPath}`,
      method: "GET",
    });
    assert.equal(replayPlaylistRes.status, 200);
    const publishedFinalM3u8 = replayPlaylistRes.body.toString("utf8");
    assert.ok(publishedFinalM3u8.includes("#EXT-X-ENDLIST"));
    const finalMediaRefs = [
      ...publishedFinalM3u8.matchAll(
        /https:\/\/swarm-gateway\.fixture\.test\/bzz\/([0-9a-f]{64})\//g,
      ),
    ].map((m) => m[1]!);
    assert.equal(finalMediaRefs.length, 3);
    assert.deepEqual(swarmUploads.get(finalMediaRefs[0]!), initBytes);
    assert.deepEqual(swarmUploads.get(finalMediaRefs[1]!), seg1Bytes);
    assert.deepEqual(swarmUploads.get(finalMediaRefs[2]!), seg2Bytes);
    assert.ok(swarmEvents.some((e) => e.method === "POST" && e.path === "/bzz"));
    assert.ok(swarmEvents.some((e) => e.method === "POST" && e.path.startsWith("/soc/")));

    const liveExit = await liveLauncher.stop();
    assert.equal(liveExit.code, 0, `live launcher exit: ${liveLauncher.logs()}`);
  },
);
