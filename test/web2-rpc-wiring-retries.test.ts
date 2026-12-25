import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Address, Hex } from "viem";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import { startManagedKeyAgent } from "../deploy/linux/managed-key-channel.ts";
import type { OperationLease } from "../deploy/linux/backend-state.ts";
import { createProductionWeb2BootstrapInputs } from "../deploy/linux/web2-production-bootstrap.ts";
import { proofsAtOnce } from "../packages/community/chain.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { validateConfig, type LegacyCommunityConfig } from "../packages/community/config-manifest.ts";
import { policyDocument, type HostedPolicy } from "../packages/community/hosted-enrollment.ts";
import { communityId } from "../packages/community/manifest-core.ts";
import {
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import { ownerGrantDigest, validateOwnerGrant } from "../packages/release/owner-grant.ts";
import { privateKeyToAccount } from "viem/accounts";
import { firstSong } from "../services/first-song-profile.ts";
import { firstSongRuntime } from "../services/first-song-runtime.ts";
import { configuration as baselineConfiguration } from "./fixtures/release-admission.ts";
import { ownerController } from "./fixtures/owner-song-job.ts";
import {
  communityFetch,
  communityScheduled,
  TelegramSignupFreeStateImplementation,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import type { HistoricalCommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import {
  configuredHostedRuntime,
  type HostedCommunityEnv,
} from "../services/hosted-community-runtime.ts";

const DEFAULT_CARROT_RPC = "https://carrot.megaeth.com/rpc";

async function withMockedFetch<T>(
  mock: typeof fetch,
  run: () => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function makeCommunityFixture(customRpcUrl: string): {
  deployment: HistoricalCommunityDeploymentProfile;
  config: LegacyCommunityConfig;
} {
  const registry = "0x00000000000000000000000000000000000000aa" as Address;
  const directory = "0x00000000000000000000000000000000000000bb" as Address;
  const posts = "0x00000000000000000000000000000000000000cc" as Address;
  const id = communityId(6343, registry);

  const deployment: HistoricalCommunityDeploymentProfile = {
    schema: "pirate.community-deployment/1",
    origin: "https://community.example",
    name: "Test Community",
    planId: hashText("rpc-wiring-plan").slice(2),
    postingPeriod: "2026-12",
    rpcUrl: customRpcUrl,
    ipfsGateways: ["https://gateway.example"],
    managedOrigin: "https://managed.example",
    creatorOrigin: "https://creator.example",
    directoryProfile: {
      chainId: 6343,
      communityId: id,
      registry,
      directory,
      directoryCodeHash: ("0x" + "11".repeat(32)) as Hex,
      deploymentBlock: "1",
    },
    posts: {
      address: posts,
      runtimeCodeHash: ("0x" + "22".repeat(32)) as Hex,
      deploymentBlock: "1",
    },
  };

  const config: LegacyCommunityConfig = {
    schema: "pirate.community-config/1",
    chainId: 6343,
    directory,
    communityId: id,
    registry,
    tld: "pirate",
    configurationRevision: 1,
    postsContract: posts,
    controller: "0x00000000000000000000000000000000000000c1",
    publisher: "0x00000000000000000000000000000000000000c2",
    operatorPayments: "0x00000000000000000000000000000000000000c3",
    learningRecords: "0x00000000000000000000000000000000000000c4",
    app: {
      label: "community",
      tokenGeneration: "0",
      origin: deployment.origin,
      httpsAlias: null,
      hnsIngress: "none",
    },
    feed: { endpoint: `${deployment.origin}/api/feed`, signingKeyId: "k1" },
    policies: {
      admission: { version: "1", sha256: ("0x" + "33".repeat(32)) as Hex },
      moderationSigner: "0x00000000000000000000000000000000000000c5",
    },
    publisherRevocations: [],
  };

  return { deployment, config };
}

function makeHostedPolicy(): HostedPolicy {
  return {
    schema: "pirate.hosted-enrollment-policy/1",
    pilotId: "rpc-wiring-retries-test",
    serviceOrigin: "https://hosted.example",
    deployment: {
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: "0x00000000000000000000000000000000000000d1",
      directoryCodeHash: directoryV3Build.runtimeCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "a".repeat(40),
      deploymentBlock: 1n,
    },
    registrar: "0x00000000000000000000000000000000000000a1",
    funder: "0x00000000000000000000000000000000000000b1",
    registrarRevision: "1",
    noticeSha256: hashText("rpc wiring retries test notice"),
    inviteMaxSeconds: 3600,
    challengeSeconds: 1800,
    maxSafeBlockAgeSeconds: 300,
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
}

function stubStopFetch(seenUrls: string[]): typeof fetch {
  return async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    seenUrls.push(url);
    let reqId: unknown = 1;
    if (typeof init?.body === "string") {
      try {
        reqId = (JSON.parse(init.body) as { id?: unknown }).id ?? 1;
      } catch {
        reqId = 1;
      }
    }
    // Return HTTP 200 JSON-RPC error so readRetryingFetch stops immediately without backoff.
    return Response.json(
      {
        jsonrpc: "2.0",
        id: reqId,
        error: { code: -32000, message: "stub_rpc_stop" },
      },
      { status: 200 },
    );
  };
}

test("communityFetch public reads path routes JSON-RPC requests to configured deployment.rpcUrl instead of default carrot RPC", async () => {
  const customRpcUrl = "https://custom-community-rpc.example/rpc";
  const { deployment, config } = makeCommunityFixture(customRpcUrl);

  const sqlite = openSqliteD1(":memory:");
  const seenUrls: string[] = [];
  try {
    const env = {
      DB: sqlite as unknown as D1Database,
      COMMUNITY_NAME: "Test Community",
    } as unknown as CommunityEnv;

    const ports: CommunityDependencies = {
      deployment,
      configuration: async () => config,
      verifyLogin: async () => false,
      creatorHealth: async () => false,
      // Intentionally omit publicReads so communityFetch constructs the fallback client.
    };

    await withMockedFetch(stubStopFetch(seenUrls), async () => {
      await communityFetch(
        new Request(`${deployment.origin}/api/public/community`, {
          method: "GET",
        }),
        env,
        ports,
      ).catch(() => undefined);
    });

    assert.ok(
      seenUrls.length >= 1,
      "expected communityFetch public reads path to issue at least one JSON-RPC request",
    );
    assert.equal(
      seenUrls.includes(DEFAULT_CARROT_RPC),
      false,
      "must not fall back to default carrot RPC endpoint",
    );
    assert.ok(
      seenUrls.every((url) => url === customRpcUrl),
      `expected all JSON-RPC requests to target ${customRpcUrl}, got: ${JSON.stringify(seenUrls)}`,
    );
  } finally {
    sqlite.close();
  }
});

test("communityScheduled study recovery path with publicReads omitted never falls back to default carrot RPC", async () => {
  const customRpcUrl = "https://custom-scheduled-rpc.example/rpc";
  const { deployment, config } = makeCommunityFixture(customRpcUrl);

  const sqlite = openSqliteD1(":memory:");
  const seenUrls: string[] = [];
  let configurationCalls = 0;
  try {
    const env = {
      DB: sqlite as unknown as D1Database,
      COMMUNITY_NAME: "Test Community",
      STUDY_RESULTS_V3_CONTRACT: config.learningRecords,
    } as unknown as CommunityEnv;

    const ports: CommunityDependencies = {
      deployment,
      configuration: async () => {
        configurationCalls += 1;
        return config;
      },
      verifyLogin: async () => false,
      creatorHealth: async () => false,
      now: () => 1_760_000_000_000,
      // Intentionally omit publicReads so communityScheduled exercises its fallback client.
    };

    await withMockedFetch(stubStopFetch(seenUrls), async () => {
      await communityScheduled(env, ports).catch(() => undefined);
    });

    assert.ok(
      configurationCalls >= 1,
      "expected communityScheduled to enter the STUDY_RESULTS_V3_CONTRACT recovery branch",
    );
    assert.equal(
      seenUrls.includes(DEFAULT_CARROT_RPC),
      false,
      "communityScheduled must never fall back to default carrot RPC",
    );
    assert.ok(
      seenUrls.every((url) => url === customRpcUrl),
      `expected any JSON-RPC requests to target ${customRpcUrl}, got: ${JSON.stringify(seenUrls)}`,
    );
  } finally {
    sqlite.close();
  }
});

test("TelegramSignupFreeStateImplementation routes JSON-RPC requests to configured deployment.rpcUrl instead of default carrot RPC", async () => {
  const customRpcUrl = "https://custom-telegram-rpc.example/rpc";
  const { deployment } = makeCommunityFixture(customRpcUrl);

  const sqlite = openSqliteD1(":memory:");
  const seenUrls: string[] = [];
  try {
    const env = {
      DB: sqlite as unknown as D1Database,
      COMMUNITY_NAME: "Test Community",
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      COMMUNITY_TELEGRAM_SERVICE: {
        async fetch() {
          return Response.json({ botId: "90001", generation: 1 });
        },
      },
    } as unknown as CommunityEnv;

    const doState = new TelegramSignupFreeStateImplementation(
      { storage: {} } as unknown as DurableObjectState,
      env,
    );

    await withMockedFetch(stubStopFetch(seenUrls), async () => {
      await doState.alarm().catch(() => undefined);
    });

    assert.ok(
      seenUrls.length >= 1,
      "expected TelegramSignupFreeStateImplementation to issue at least one JSON-RPC request",
    );
    assert.equal(
      seenUrls.includes(DEFAULT_CARROT_RPC),
      false,
      "TelegramSignupFreeStateImplementation must not fall back to default carrot RPC",
    );
    assert.ok(
      seenUrls.every((url) => url === customRpcUrl),
      `expected all Telegram JSON-RPC requests to target ${customRpcUrl}, got: ${JSON.stringify(seenUrls)}`,
    );
  } finally {
    sqlite.close();
  }
});

test("a Telegram message is taken in while the chain cannot be read", async () => {
  const { deployment } = makeCommunityFixture("https://down-rpc.example/rpc");
  const sqlite = openSqliteD1(":memory:");
  const taken: string[] = [];
  try {
    const env = {
      DB: sqlite as unknown as D1Database,
      COMMUNITY_NAME: "Test Community",
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(deployment),
      TELEGRAM_SIGNUP_FREE: {
        getByName: (name: string) => ({
          async fetch() {
            taken.push(name);
            return Response.json({ ok: true });
          },
        }),
      },
    } as unknown as CommunityEnv;
    const response = await communityFetch(
      new Request(`${deployment.origin}/api/telegram/webhook`, { method: "POST", body: "{}" }),
      env,
      {
        deployment,
        configuration: async () => {
          throw new Error("chain_unreachable");
        },
        verifyLogin: async () => false,
        creatorHealth: async () => false,
      },
    );
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(taken, [deployment.directoryProfile.communityId]);
  } finally {
    sqlite.close();
  }
});

test("configuredHostedRuntime retries transient 503/429 on read methods and never retries eth_sendRawTransaction", async () => {
  const rpcUrl = "https://hosted-rpc.example/rpc";
  const sqlite = openSqliteD1(":memory:");
  try {
    const configPayload = {
      schema: "pirate.hosted-community-runtime/1" as const,
      policy: policyDocument(makeHostedPolicy()),
      rpcUrl,
      configurationGateway: "https://gateway.example/ipfs/",
      schemaContext: {
        schema: "pirate.hosted-schema-alchemy/1" as const,
        table: "__alchemy_migrations" as const,
        migrations: [
          {
            name: "0001_hosted_enrollment.sql",
            hash: hashText("0001_hosted_enrollment.sql").slice(2),
          },
        ],
      },
    };
    const configJson = canonical(configPayload);
    const env: HostedCommunityEnv = {
      DB: sqlite as unknown as D1Database,
      HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
      HOSTED_COMMUNITY_CONFIGURATION_JSON: configJson,
      HOSTED_COMMUNITY_CONFIGURATION_SHA256: hashText(configJson),
    };

    const runtime = configuredHostedRuntime(env);
    const counts = new Map<string, number>();
    const redirects: Array<RequestRedirect | undefined> = [];

    await withMockedFetch(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      assert.equal(url, rpcUrl);
      redirects.push(init?.redirect);
      const rawBody =
        typeof init?.body === "string"
          ? init.body
          : input instanceof Request
            ? await input.clone().text()
            : "";
      const parsed = JSON.parse(rawBody) as { id: number; method: string };
      const attempt = (counts.get(parsed.method) ?? 0) + 1;
      counts.set(parsed.method, attempt);

      if (parsed.method === "eth_getBlockByNumber") {
        if (attempt === 1) return new Response("service unavailable", { status: 503 });
        return Response.json({ jsonrpc: "2.0", id: parsed.id, result: null });
      }
      if (parsed.method === "eth_call") {
        if (attempt === 1) return new Response("rate limited", { status: 429 });
        return Response.json({ jsonrpc: "2.0", id: parsed.id, result: "0x" });
      }
      if (parsed.method === "eth_sendRawTransaction") {
        return new Response("service unavailable", { status: 503 });
      }
      return Response.json(
        { jsonrpc: "2.0", id: parsed.id, error: { code: -32601, message: "unexpected" } },
        { status: 200 },
      );
    }, async () => {
      const block = await runtime.client.request({
        method: "eth_getBlockByNumber",
        params: ["latest", false],
      });
      assert.equal(block, null);
      assert.equal(counts.get("eth_getBlockByNumber"), 2);

      const callResult = await runtime.client.request({
        method: "eth_call",
        params: [{ to: "0x0000000000000000000000000000000000000001", data: "0x" }, "latest"],
      });
      assert.equal(callResult, "0x");
      assert.equal(counts.get("eth_call"), 2);

      await assert.rejects(() =>
        runtime.client.sendRawTransaction({ serializedTransaction: "0x01" }),
      );
      assert.equal(counts.get("eth_sendRawTransaction"), 1);
    });

    assert.ok(
      redirects.length === 5 && redirects.every((mode) => mode === "manual"),
      `expected redirect: "manual" on every hosted RPC attempt, got ${JSON.stringify(redirects)}`,
    );
  } finally {
    sqlite.close();
  }
});

test("createProductionWeb2BootstrapInputs retries transient 503 on read-only JSON-RPC methods through fixtureTransport without retrying eth_sendRawTransaction", async () => {
  const counts = new Map<string, number>();
  const rpcServer = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id: number;
      method: string;
    };
    const attempt = (counts.get(parsed.method) ?? 0) + 1;
    counts.set(parsed.method, attempt);

    if (parsed.method === "eth_getBlockByNumber") {
      if (attempt === 1) {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("service unavailable");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: null }));
      return;
    }
    if (parsed.method === "eth_call") {
      if (attempt === 1) {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("service unavailable");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: "0x" }));
      return;
    }
    if (parsed.method === "eth_sendRawTransaction") {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("service unavailable");
      return;
    }
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error: { code: -32601, message: "unexpected" } }));
  });

  await new Promise<void>((resolve, reject) => {
    rpcServer.once("error", reject);
    rpcServer.listen(0, "127.0.0.1", () => resolve());
  });
  const rpcAddress = rpcServer.address();
  assert.ok(rpcAddress && typeof rpcAddress === "object");
  const upstreamOrigin = `http://127.0.0.1:${rpcAddress.port}`;

  const work = await realpath(await mkdtemp(join(tmpdir(), "web2-rpc-retries-")));
  const controlDirectory = join(work, "control");
  const wizardDirectory = join(work, "wizard");
  const signingDirectory = join(work, "signing");
  const agentSock = join(work, "agent.sock");
  const authKeyFile = join(work, "auth.key");
  const configPath = join(work, "backend.json");

  const socketServer = createNetServer();
  let replacement: Awaited<ReturnType<typeof startManagedKeyAgent>> | undefined;
  let inputs: Awaited<ReturnType<typeof createProductionWeb2BootstrapInputs>> | undefined;

  try {
    await mkdir(controlDirectory, { recursive: true, mode: 0o700 });
    const maintenanceDirectory = join(work, "maintenance");
    await mkdir(maintenanceDirectory, { mode: 0o700 });
    await mkdir(wizardDirectory, { recursive: true, mode: 0o700 });
    await mkdir(signingDirectory, { recursive: true, mode: 0o700 });
    await writeFile(authKeyFile, randomBytes(32), { mode: 0o600 });

    await new Promise<void>((resolve, reject) => {
      socketServer.once("error", reject);
      socketServer.listen(agentSock, () => resolve());
    });
    await chmod(agentSock, 0o600);

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spkiDer = publicKey.export({ format: "der", type: "spki" });
    const trust = {
      keyId: createHash("sha256").update(spkiDer).digest("hex"),
      spki: spkiDer.toString("base64"),
    };
    const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });

    const installationId = "rpc-retries-install-1";
    const artifactDigest = hashText("rpc retries test artifact");
    const sourceDigest = hashText("rpc retries test source");
    const fixtureOrigin = "https://rpc.fixture.example";
    const rpcTransportUrl = `${fixtureOrigin}/rpc`;
    const hostedPolicy = makeHostedPolicy();

    const signedBootstrap = signRecord(
      {
        schema: "pirate.linux-web2-bootstrap-release/1",
        artifactDigest,
        sourceDigest,
      },
      trust,
      pkcs8,
    );

    const signedBindingPolicy = signRecord(
      {
        schema: "pirate.web2-runtime-binding-policy/1",
        bootstrapArtifactDigest: artifactDigest,
        bootstrapSourceDigest: sourceDigest,
        installationId,
        generation: 1,
        origin: "https://community.example",
        publisherCustody: {
          keyReference: "community-publisher",
          generation: 1,
          publisher: "0x00000000000000000000000000000000000000c2",
        },
        target: { installationId, maintenanceDirectory },
        graph: {
          installationId,
          applicationBindings: [], secretBindings: [], actors: [],
          allowedOrigins: [fixtureOrigin],
          fixtureTransport: {
            schema: "pirate.linux-local-fixture-transport/1",
            peer: "10.0.0.2",
            routes: [{ origin: fixtureOrigin, upstream: upstreamOrigin }],
          },
        },
        currentAdmissionFile: join(work, "admission.json"),
        bindingDirectory: work,
      },
      trust,
      pkcs8,
    );

    await writeFile(
      configPath,
      JSON.stringify({
        schema: "pirate.production-web2-bootstrap/1",
        installationId,
        controlDirectory,
        trust,
        bootstrap: signedBootstrap,
        bindingPolicy: signedBindingPolicy,
        keyAuthenticationFile: authKeyFile,
        keyAgent: { socket: agentSock, web2SigningDirectory: signingDirectory },
        managedInputsFile: join(work, "unused-managed-inputs.json"),
        managedInputsTrust: trust,
        rpcTransportUrl,
        signingOrigin: "https://signing.example",
        wizardDirectory,
        media: { keyRef: "community-media", keyGeneration: 1 },
        speech: { keyRef: "community-speech", keyGeneration: 1 },
        dns: { serverIpv4: "203.0.113.10" },
        canonicalIngress: { port: 443, caFile: join(work, "unused-ca.pem") },
        wizard: {
          notice: "rpc retries test notice",
          deployment: { rpcUrl: rpcTransportUrl, ipfsGateways: [] },
          configuration: {},
          policy: policyDocument(hostedPolicy),
        },
      }),
      { mode: 0o600 },
    );

    inputs = await createProductionWeb2BootstrapInputs(configPath, {}, undefined, { serviceStart: true });
    const client = inputs.binding.chain.client;

    const block = await client.request({
      method: "eth_getBlockByNumber",
      params: ["latest", false],
    });
    assert.equal(block, null);
    assert.equal(counts.get("eth_getBlockByNumber"), 2);

    const callResult = await client.request({
      method: "eth_call",
      params: [{ to: "0x0000000000000000000000000000000000000001", data: "0x" }, "latest"],
    });
    assert.equal(callResult, "0x");
    assert.equal(counts.get("eth_call"), 2);

    await assert.rejects(() =>
      client.sendRawTransaction({ serializedTransaction: "0x01" }),
    );
    assert.equal(counts.get("eth_sendRawTransaction"), 1);

    // The installed service's own channel follows a replaced key agent.
    await new Promise<void>((resolve) => socketServer.close(() => resolve()));
    const mediaKey = randomBytes(32);
    await writeFile(join(work, "media.key"), mediaKey, { mode: 0o600 });
    await writeFile(join(work, "issuer.der"), pkcs8, { mode: 0o600 });
    replacement = await startManagedKeyAgent({
      socket: agentSock, directory: work, installationId, authenticationKey: await readFile(authKeyFile),
      lease: { assertHeld: async () => {} } as OperationLease,
      keys: [{ ref: "community-media", generation: 1, path: join(work, "media.key"), bytes: 32 }],
      signingKeyFile: join(work, "issuer.der"), trust, permittedProfileDigests: new Set(), capturedRoots: [],
    });
    const channel = inputs.communityStorage!.channel;
    assert.equal(
      await channel.withKey("community-media", 1, async (bytes) => Buffer.from(bytes).toString("hex")),
      mediaKey.toString("hex"),
    );
  } finally {
    if (inputs) await inputs.closeControl();
    await replacement?.close();
    await new Promise<void>((resolve) => socketServer.close(() => resolve()));
    await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
    await rm(work, { recursive: true, force: true });
  }
});

test("createProductionWeb2BootstrapInputs batches concurrent reads through fixtureTransport with rate-limit retry, error isolation, batch refusal fallback, and single-shot broadcast", async () => {
  type RpcCall = { id: number; method: string; params?: unknown[] };
  let mode: "reversed" | "partial-error" | "rate-limit-once" | "refuse-400" | "broadcast-drop" = "reversed";
  let rateLimitAttempts = 0;
  let broadcastAttempts = 0;
  const recorded: { batch: boolean; methods: string[] }[] = [];

  const answerOne = (call: RpcCall) => ({
    jsonrpc: "2.0",
    id: call.id,
    result:
      call.method === "eth_chainId"
        ? "0x18c7"
        : call.method === "eth_getBlockByNumber"
          ? null
          : call.method === "eth_call"
            ? "0x1234"
            : call.method === "eth_getLogs"
              ? []
              : "0x1",
  });

  const rpcServer = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RpcCall | RpcCall[];
    const isBatch = Array.isArray(parsed);
    const calls = isBatch ? parsed : [parsed];
    recorded.push({ batch: isBatch, methods: calls.map((c) => c.method) });

    if (calls.some((c) => c.method === "eth_sendRawTransaction")) {
      broadcastAttempts++;
      if (mode === "broadcast-drop") {
        req.socket.destroy();
        return;
      }
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("service unavailable");
      return;
    }
    if (isBatch && mode === "refuse-400") {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("batch requests not supported");
      return;
    }
    if (isBatch && mode === "rate-limit-once") {
      rateLimitAttempts++;
      if (rateLimitAttempts === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32005, message: "Rate limit exceeded" } }));
        return;
      }
    }
    if (isBatch && mode === "partial-error") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          calls.map((call) =>
            call.method === "eth_call"
              ? { jsonrpc: "2.0", id: call.id, error: { code: -32000, message: "execution error" } }
              : answerOne(call),
          ),
        ),
      );
      return;
    }
    const out = isBatch ? calls.map(answerOne).reverse() : answerOne(calls[0]!);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(out));
  });

  await new Promise<void>((resolve, reject) => {
    rpcServer.once("error", reject);
    rpcServer.listen(0, "127.0.0.1", () => resolve());
  });
  const rpcAddress = rpcServer.address();
  assert.ok(rpcAddress && typeof rpcAddress === "object");
  const upstreamOrigin = `http://127.0.0.1:${rpcAddress.port}`;

  const work = await realpath(await mkdtemp(join(tmpdir(), "web2-rpc-batch-")));
  const controlDirectory = join(work, "control");
  const wizardDirectory = join(work, "wizard");
  const signingDirectory = join(work, "signing");
  const agentSock = join(work, "agent.sock");
  const authKeyFile = join(work, "auth.key");
  const configPath = join(work, "backend.json");
  const socketServer = createNetServer();
  let inputs: Awaited<ReturnType<typeof createProductionWeb2BootstrapInputs>> | undefined;
  let refusalInputs: Awaited<ReturnType<typeof createProductionWeb2BootstrapInputs>> | undefined;

  try {
    await mkdir(controlDirectory, { recursive: true, mode: 0o700 });
    const maintenanceDirectory = join(work, "maintenance");
    await mkdir(maintenanceDirectory, { mode: 0o700 });
    await mkdir(wizardDirectory, { recursive: true, mode: 0o700 });
    await mkdir(signingDirectory, { recursive: true, mode: 0o700 });
    await writeFile(authKeyFile, randomBytes(32), { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      socketServer.once("error", reject);
      socketServer.listen(agentSock, () => resolve());
    });
    await chmod(agentSock, 0o600);

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const spkiDer = publicKey.export({ format: "der", type: "spki" });
    const trust = {
      keyId: createHash("sha256").update(spkiDer).digest("hex"),
      spki: spkiDer.toString("base64"),
    };
    const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
    const installationId = "rpc-batch-install-1";
    const artifactDigest = hashText("rpc batch test artifact");
    const sourceDigest = hashText("rpc batch test source");
    const fixtureOrigin = "https://rpc.fixture.example";
    const rpcTransportUrl = `${fixtureOrigin}/rpc`;
    const hostedPolicy = makeHostedPolicy();

    await writeFile(
      configPath,
      JSON.stringify({
        schema: "pirate.production-web2-bootstrap/1",
        installationId,
        controlDirectory,
        trust,
        bootstrap: signRecord(
          { schema: "pirate.linux-web2-bootstrap-release/1", artifactDigest, sourceDigest },
          trust,
          pkcs8,
        ),
        bindingPolicy: signRecord(
          {
            schema: "pirate.web2-runtime-binding-policy/1",
            bootstrapArtifactDigest: artifactDigest,
            bootstrapSourceDigest: sourceDigest,
            installationId,
            generation: 1,
            origin: "https://community.example",
            publisherCustody: {
              keyReference: "community-publisher",
              generation: 1,
              publisher: "0x00000000000000000000000000000000000000c2",
            },
            target: { installationId, maintenanceDirectory },
            graph: {
              installationId,
              applicationBindings: [], secretBindings: [], actors: [],
              allowedOrigins: [fixtureOrigin],
              fixtureTransport: {
                schema: "pirate.linux-local-fixture-transport/1",
                peer: "10.0.0.2",
                routes: [{ origin: fixtureOrigin, upstream: upstreamOrigin }],
              },
            },
            currentAdmissionFile: join(work, "admission.json"),
            bindingDirectory: work,
          },
          trust,
          pkcs8,
        ),
        keyAuthenticationFile: authKeyFile,
        keyAgent: { socket: agentSock, web2SigningDirectory: signingDirectory },
        managedInputsFile: join(work, "unused-managed-inputs.json"),
        managedInputsTrust: trust,
        rpcTransportUrl,
        signingOrigin: "https://signing.example",
        wizardDirectory,
        media: { keyRef: "community-media", keyGeneration: 1 },
        speech: { keyRef: "community-speech", keyGeneration: 1 },
        dns: { serverIpv4: "203.0.113.10" },
        canonicalIngress: { port: 443, caFile: join(work, "unused-ca.pem") },
        wizard: {
          notice: "rpc batch test notice",
          deployment: { rpcUrl: rpcTransportUrl, ipfsGateways: [] },
          configuration: {},
          policy: policyDocument(hostedPolicy),
        },
      }),
      { mode: 0o600 },
    );

    inputs = await createProductionWeb2BootstrapInputs(configPath, {}, undefined, { serviceStart: true });
    const client = inputs.binding.chain.client;
    assert.equal(client.cacheTime, 0);
    assert.equal(proofsAtOnce(client, 8), 1);

    // 1. Concurrent reads arrive as one JSON array through fixtureTransport; eth_getLogs stays separate.
    const [chainId, block, callResult, logs] = await Promise.all([
      client.getChainId(),
      client.request({ method: "eth_getBlockByNumber", params: ["latest", false] }),
      client.request({ method: "eth_call", params: [{ to: "0x0000000000000000000000000000000000000001", data: "0x" }, "latest"] }),
      client.getLogs({ fromBlock: 1n, toBlock: 2n }),
    ]);
    assert.equal(chainId, 6343);
    assert.equal(block, null);
    assert.equal(callResult, "0x1234");
    assert.deepEqual(logs, []);
    assert.equal(recorded.length, 2);
    assert.deepEqual(
      recorded.find((r) => r.batch)?.methods.slice().sort(),
      ["eth_call", "eth_chainId", "eth_getBlockByNumber"],
    );
    assert.deepEqual(recorded.find((r) => !r.batch)?.methods, ["eth_getLogs"]);

    // 2. Single item error inside a 200 batch rejects only that caller.
    recorded.length = 0;
    mode = "partial-error";
    const [okChain, badCall, okBlock] = await Promise.allSettled([
      client.getChainId(),
      client.request({ method: "eth_call", params: [{ to: "0x0000000000000000000000000000000000000001", data: "0x" }, "latest"] }),
      client.request({ method: "eth_getBlockByNumber", params: ["latest", false] }),
    ]);
    assert.deepEqual(okChain, { status: "fulfilled", value: 6343 });
    assert.deepEqual(okBlock, { status: "fulfilled", value: null });
    assert.equal(badCall.status, "rejected");
    assert.match(String((badCall as PromiseRejectedResult).reason), /execution error/);
    assert.deepEqual(recorded.map((r) => r.batch), [true]);

    // 3. Whole-batch HTTP 200 -32005 rate limit retries as a batch without splitting.
    recorded.length = 0;
    mode = "rate-limit-once";
    const retried = await Promise.all([
      client.getChainId(),
      client.request({ method: "eth_call", params: [{ to: "0x0000000000000000000000000000000000000001", data: "0x" }, "latest"] }),
    ]);
    assert.deepEqual(retried, [6343, "0x1234"]);
    assert.deepEqual(recorded.map((r) => r.batch), [true, true]);

    // 4. Broadcast with dropped response stays single-shot and never joins a batch.
    recorded.length = 0;
    mode = "broadcast-drop";
    const [txRes, cRes, bRes] = await Promise.allSettled([
      client.sendRawTransaction({ serializedTransaction: "0x01" }),
      client.getChainId(),
      client.request({ method: "eth_getBlockByNumber", params: ["latest", false] }),
    ]);
    assert.equal(txRes.status, "rejected");
    assert.equal(broadcastAttempts, 1);
    assert.deepEqual(cRes, { status: "fulfilled", value: 6343 });
    assert.deepEqual(bRes, { status: "fulfilled", value: null });
    assert.deepEqual(recorded.filter((r) => !r.batch).map((r) => r.methods), [["eth_sendRawTransaction"]]);
    assert.equal(recorded.filter((r) => r.batch).length, 1);

    // 5. Batch refusal falls back to single reads and remembers refusal on a fresh client.
    await inputs.closeControl();
    inputs = undefined;
    recorded.length = 0;
    mode = "refuse-400";
    refusalInputs = await createProductionWeb2BootstrapInputs(configPath, {}, undefined, { serviceStart: true });
    const fallbackClient = refusalInputs.binding.chain.client;
    assert.deepEqual(await Promise.all([fallbackClient.getChainId(), fallbackClient.request({ method: "eth_call", params: [{ to: "0x0000000000000000000000000000000000000001", data: "0x" }, "latest"] })]), [6343, "0x1234"]);
    assert.deepEqual(await Promise.all([fallbackClient.getChainId(), fallbackClient.request({ method: "eth_call", params: [{ to: "0x0000000000000000000000000000000000000001", data: "0x" }, "latest"] })]), [6343, "0x1234"]);
    assert.equal(recorded.filter((r) => r.batch).length, 1);
    assert.equal(recorded.length, 5);
  } finally {
    if (inputs) await inputs.closeControl();
    if (refusalInputs) await refusalInputs.closeControl();
    await new Promise<void>((resolve) => socketServer.close(() => resolve()));
    await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
    await rm(work, { recursive: true, force: true });
  }
});

test("firstSongRuntime batches concurrent reads, reports single methods to observe, isolates logs and broadcasts, and keeps proofsAtOnce at 1", async () => {
  type RpcCall = { id: number; method: string; params?: unknown[] };
  let mode: "normal" | "partial-error" | "rate-limit-once" | "refuse-400" = "normal";
  let rateLimitAttempts = 0;
  let broadcastAttempts = 0;
  const recorded: { batch: boolean; methods: string[] }[] = [];

  const answerOne = (call: RpcCall) => ({
    jsonrpc: "2.0",
    id: call.id,
    result:
      call.method === "eth_chainId"
        ? "0x18c7"
        : call.method === "eth_blockNumber"
          ? "0x2a"
          : call.method === "eth_getTransactionCount"
            ? "0x7"
            : call.method === "eth_gasPrice"
              ? "0x3b9aca00"
              : call.method === "eth_getLogs"
                ? []
                : "0x1",
  });

  const rpcServer = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RpcCall | RpcCall[];
    const isBatch = Array.isArray(parsed);
    const calls = isBatch ? parsed : [parsed];
    recorded.push({ batch: isBatch, methods: calls.map((c) => c.method) });

    if (calls.some((c) => c.method === "eth_sendRawTransaction")) {
      broadcastAttempts++;
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("service unavailable");
      return;
    }
    if (isBatch && mode === "refuse-400") {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("batch not supported");
      return;
    }
    if (isBatch && mode === "rate-limit-once") {
      rateLimitAttempts++;
      if (rateLimitAttempts === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32005, message: "Rate limit exceeded" } }));
        return;
      }
    }
    if (isBatch && mode === "partial-error") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          calls.map((call) =>
            call.method === "eth_gasPrice"
              ? { jsonrpc: "2.0", id: call.id, error: { code: -32000, message: "fee unavailable" } }
              : answerOne(call),
          ),
        ),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(isBatch ? calls.map(answerOne).reverse() : answerOne(calls[0]!)));
  });

  await new Promise<void>((resolve, reject) => {
    rpcServer.once("error", reject);
    rpcServer.listen(0, "127.0.0.1", () => resolve());
  });
  const rpcAddress = rpcServer.address();
  assert.ok(rpcAddress && typeof rpcAddress === "object");
  const rpcUrl = `http://127.0.0.1:${rpcAddress.port}`;

  try {
    const owner = privateKeyToAccount(`0x${"51".repeat(32)}`);
    const publisherKey = `0x${"12".repeat(32)}` as Hex;
    const publisher = privateKeyToAccount(publisherKey);
    const configuration = validateConfig({
      ...baselineConfiguration,
      controller: ownerController.address.toLowerCase(),
      publisher: publisher.address.toLowerCase(),
      app: { ...baselineConfiguration.app, origin: firstSong.origin },
      feed: { ...baselineConfiguration.feed, endpoint: firstSong.origin + "/api/feed" },
      policies: {
        ...baselineConfiguration.policies,
        admission: {
          version: UNREGISTERED_OWNER_POLICY_VERSION,
          sha256: UNREGISTERED_OWNER_POLICY_HASH,
        },
      },
    });
    const now = Math.floor(Date.now() / 1000);
    const draft = {
      schema: "pirate.owner-publishing-grant/1" as const,
      sha256: "0x" + "00".repeat(32),
      communityId: configuration.communityId,
      communityOrigin: configuration.app.origin,
      ownerWallet: owner.address.toLowerCase(),
      policy: configuration.policies.admission,
      destination: {
        chainId: configuration.chainId,
        postsContract: configuration.postsContract,
        publisher: configuration.publisher,
      },
      validFrom: now - 60,
      expiresAt: now + 3600,
      limits: {
        songs: 3,
        pinAdds: 15,
        pinBytes: "67108864",
        recognitionRequests: 12,
        postFeeWei: "90000000000000",
      },
    };
    const grant = validateOwnerGrant({ ...draft, sha256: ownerGrantDigest(draft) });
    const body = {
      schema: "pirate.owner-publishing-authorization/1",
      communityId: configuration.communityId,
      ownerWallet: owner.address.toLowerCase(),
      policy: configuration.policies.admission,
      validFrom: now - 60,
      expiresAt: now + 3600,
    };
    const authorization = {
      authorization: body,
      signature: await ownerController.signMessage({ message: { raw: hashJson(body) as Hex } }),
    };
    const env = {
      DB: {} as D1Database,
      MEDIA: {} as R2Bucket,
      COMMUNITY_PUBLISHER_PRIVATE_KEY: publisherKey,
      MANAGED_PROFILE_HASH: `0x${"c".repeat(64)}`,
      OWNER_GRANT_JSON: JSON.stringify(grant),
      OWNER_AUTHORIZATION_JSON: JSON.stringify(authorization),
    };
    const deployment = { ...firstSong, rpcUrl };
    const observed: string[] = [];
    const runtime = firstSongRuntime(env, configuration, async () => configuration, deployment, (method) => observed.push(method));
    const client = runtime.posting.client;
    assert.equal(proofsAtOnce(client, 8), 1);

    const [chainId, blockNum, nonce, gasPrice, logs, sent] = await Promise.allSettled([
      client.getChainId(),
      client.getBlockNumber({ cacheTime: 0 }),
      client.getTransactionCount({ address: publisher.address }),
      client.getGasPrice(),
      client.getLogs({ fromBlock: 1n, toBlock: 2n }),
      client.sendRawTransaction({ serializedTransaction: "0x01" }),
    ]);
    assert.deepEqual(chainId, { status: "fulfilled", value: 6343 });
    assert.deepEqual(blockNum, { status: "fulfilled", value: 42n });
    assert.deepEqual(nonce, { status: "fulfilled", value: 7 });
    assert.deepEqual(gasPrice, { status: "fulfilled", value: 1_000_000_000n });
    assert.deepEqual(logs, { status: "fulfilled", value: [] });
    assert.equal(sent.status, "rejected");
    assert.equal(broadcastAttempts, 1);
    assert.equal(recorded.filter((r) => r.batch).length, 1);
    assert.deepEqual(
      recorded.find((r) => r.batch)?.methods.slice().sort(),
      ["eth_blockNumber", "eth_chainId", "eth_gasPrice", "eth_getTransactionCount"],
    );
    assert.deepEqual(
      observed.slice().sort(),
      ["eth_blockNumber", "eth_chainId", "eth_gasPrice", "eth_getLogs", "eth_getTransactionCount", "eth_sendRawTransaction"],
    );

    // Partial error isolation + whole-batch -32005 retry.
    recorded.length = 0;
    mode = "partial-error";
    const [okNum, badFee] = await Promise.allSettled([
      client.getBlockNumber({ cacheTime: 0 }),
      client.getGasPrice(),
    ]);
    assert.deepEqual(okNum, { status: "fulfilled", value: 42n });
    assert.equal(badFee.status, "rejected");
    assert.match(String((badFee as PromiseRejectedResult).reason), /fee unavailable/);
    assert.deepEqual(recorded.map((r) => r.batch), [true]);
    assert.deepEqual(recorded[0]!.methods.slice().sort(), ["eth_blockNumber", "eth_gasPrice"]);

    recorded.length = 0;
    mode = "rate-limit-once";
    assert.deepEqual(
      await Promise.all([client.getChainId(), client.getBlockNumber({ cacheTime: 0 })]),
      [6343, 42n],
    );
    assert.deepEqual(recorded.map((r) => r.batch), [true, true]);

    // Refusal fallback on a fresh runtime instance.
    recorded.length = 0;
    mode = "refuse-400";
    const fallbackClient = firstSongRuntime(env, configuration, async () => configuration, deployment).posting.client;
    assert.deepEqual(
      await Promise.all([fallbackClient.getChainId(), fallbackClient.getBlockNumber({ cacheTime: 0 })]),
      [6343, 42n],
    );
    assert.deepEqual(
      await Promise.all([fallbackClient.getChainId(), fallbackClient.getBlockNumber({ cacheTime: 0 })]),
      [6343, 42n],
    );
    assert.equal(recorded.filter((r) => r.batch).length, 1);
    assert.equal(recorded.length, 5);
  } finally {
    await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
  }
});
