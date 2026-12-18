import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  http,
  keccak256,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { canonical, hashText } from "../packages/community/common.ts";
import {
  buildDirectoryRecheckConfig,
  createHnsControlObserver,
  createJsonFileRecheckStateStore,
  createViemHnsVerifierWritePort,
  createViemWeb2VerifierWritePort,
  enumerateDirectoryCommunityIds,
  MAX_HNS_VERIFICATION_AGE_SECONDS,
  MAX_WEB2_VERIFICATION_AGE_SECONDS,
  MemoryRecheckStateStore,
  runDirectoryVerificationRecheckTick,
  type HnsControlProbeResult,
  type HnsParentObservationLike,
  type HnsVerifierWritePort,
  type Web2VerifierWritePort,
} from "../packages/community/directory-verification-recheck.ts";
import { preparePin, type IpfsTransport } from "../packages/community/ipfs.ts";
import { RELEASE_POLICY, RELEASE_POLICY_HASH } from "../packages/community/manifest-core.ts";
import { directoryInstanceId, sharedNamespaceId } from "../packages/community/shared-identity.ts";
import { validateWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import { readWeb2Community } from "../packages/community/web2-directory-reader.ts";
import {
  directoryV3Abi,
  directoryV3Build,
  validateWeb2Profile,
  web2ProfileDocument,
  type Web2DirectoryProfile,
} from "../packages/community/web2-directory.ts";
import {
  assertVerifierSignerAllowed,
  createDirectoryRecheckWorker,
  DIRECTORY_RECHECK_CONFIG_SCHEMA,
  DirectoryVerificationRecheckRunner,
  parseDirectoryRecheckConfig,
  verifyConfiguredVerifierRoles,
} from "../services/directory-verification-recheck-runner.ts";

const HOUR = 3_600n;
const DAY = 86_400n;

function resolveAnvilBin(): string {
  if (process.env.ANVIL_BIN) return process.env.ANVIL_BIN;
  const foundryBin = join(process.env.HOME ?? "", ".foundry", "bin", "anvil");
  if (existsSync(foundryBin)) return foundryBin;
  return "anvil";
}

async function allocateLoopbackPort(): Promise<number> {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
  return port;
}

interface OriginServerHandle {
  readonly port: number;
  readonly baseUrl: string;
  setPayload(payload: Record<string, unknown>, status?: number): void;
  close(): Promise<void>;
  restart(): Promise<void>;
}

async function startOriginServer(
  initialPayload: Record<string, unknown>,
): Promise<OriginServerHandle> {
  let payload = initialPayload;
  let statusCode = 200;
  let server: HttpServer | undefined;
  let boundPort = 0;

  const listen = async (port: number): Promise<number> => {
    const next = createHttpServer((req, res) => {
      if (req.method === "GET" && req.url === "/.well-known/pirate-client.json") {
        res.writeHead(statusCode, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404);
      res.end("not_found");
    });
    next.listen(port, "127.0.0.1");
    await once(next, "listening");
    server = next;
    return (next.address() as { port: number }).port;
  };

  boundPort = await listen(0);
  const baseUrl = `http://127.0.0.1:${boundPort}`;

  return {
    port: boundPort,
    baseUrl,
    setPayload(nextPayload, status = 200) {
      payload = nextPayload;
      statusCode = status;
    },
    async close() {
      if (!server) return;
      const closing = server;
      server = undefined;
      closing.closeAllConnections();
      await new Promise<void>((resolve) => closing.close(() => resolve()));
    },
    async restart() {
      if (server) return;
      await listen(boundPort);
    },
  };
}

function makeClientConfigPayload(
  communityId: Hex,
  canonicalOrigin: string,
): Record<string, unknown> {
  return {
    schema: "pirate.community-client-config/1",
    communityId,
    canonicalOrigin,
    apiBase: "/api",
    protocolVersions: [1],
    defaultLanguage: "en",
    supportedLanguages: ["en"],
    mirrors: [],
  };
}

async function startFixture() {
  const admin = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const registrar = privateKeyToAccount(`0x${"12".repeat(32)}`);
  const controller = privateKeyToAccount(`0x${"13".repeat(32)}`);
  const publisher = privateKeyToAccount(`0x${"14".repeat(32)}`);
  const web2Verifier = privateKeyToAccount(`0x${"15".repeat(32)}`);
  const namespaceVerifier = privateKeyToAccount(`0x${"16".repeat(32)}`);
  const listingAuthority = privateKeyToAccount(`0x${"17".repeat(32)}`);

  const port = await allocateLoopbackPort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(
    resolveAnvilBin(),
    [
      "--host", "127.0.0.1",
      "--port", String(port),
      "--chain-id", "31337",
      "--slots-in-an-epoch", "1",
      "--block-base-fee-per-gas", "0",
      "--silent",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const network = defineChain({
    id: 31337,
    name: "Local Anvil Recheck Test",
    nativeCurrency: { name: "Test Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const client: PublicClient = createPublicClient({
    chain: network,
    transport: http(rpcUrl, { retryCount: 0, timeout: 2_000 }),
    cacheTime: 0,
    pollingInterval: 15,
  });

  const ipfsStore = new Map<string, Uint8Array>();
  const ipfsServer = createHttpServer((req, res) => {
    const cid = (req.url ?? "").replace(/^\/ipfs\//, "");
    const bytes = ipfsStore.get(cid);
    if (!bytes) {
      res.writeHead(404);
      res.end("missing_ipfs_object");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(Buffer.from(bytes));
  });
  ipfsServer.listen(0, "127.0.0.1");
  await once(ipfsServer, "listening");
  const ipfsBaseUrl = `http://127.0.0.1:${(ipfsServer.address() as { port: number }).port}`;
  const ipfsTransport: IpfsTransport = async (request) => {
    const pathname = new URL(request.url).pathname;
    return fetch(`${ipfsBaseUrl}${pathname}`);
  };

  const cleanup = async () => {
    ipfsServer.closeAllConnections();
    await new Promise<void>((resolve) => ipfsServer.close(() => resolve()));
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 2_000);
      try {
        child.kill("SIGTERM");
        await exited;
      } finally {
        clearTimeout(timer);
      }
    }
  };

  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error(`anvil_exited: ${stderr}`);
      try {
        if ((await client.getChainId()) === 31337) {
          ready = true;
          break;
        }
      } catch {
        await new Promise((r) => setTimeout(r, 30));
      }
    }
    assert.ok(ready, "Anvil did not become ready");

    const rpc = async (method: string, params: unknown[] = []) => {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const json = (await response.json()) as { result: unknown; error?: unknown };
      assert.equal(json.error, undefined, JSON.stringify(json.error));
      return json.result;
    };

    const mineSafe = async () => {
      await rpc("anvil_mine", ["0x4"]);
    };

    const advanceTime = async (seconds: bigint) => {
      await rpc("evm_increaseTime", [Number(seconds)]);
      await mineSafe();
    };

    const latestTimestamp = async (): Promise<bigint> => {
      const block = await client.getBlock({ blockTag: "latest" });
      return block.timestamp;
    };

    const accounts = [
      admin, registrar, controller, publisher, web2Verifier, namespaceVerifier, listingAuthority,
    ];
    for (const acc of accounts) {
      await rpc("anvil_setBalance", [acc.address, "0x3635c9adc5dea00000"]);
    }

    const walletFor = (account: typeof admin) =>
      createWalletClient({ chain: network, transport: http(rpcUrl), account });
    const adminWallet = walletFor(admin);
    const registrarWallet = walletFor(registrar);
    const listingWallet = walletFor(listingAuthority);
    const web2Wallet = walletFor(web2Verifier);
    const hnsWallet = walletFor(namespaceVerifier);

    const loadArtifact = async (name: string) => {
      const raw = JSON.parse(await readFile(`out/${name}.sol/${name}.json`, "utf8")) as {
        abi: Abi;
        bytecode: { object: Hex };
      };
      assert.ok(raw.bytecode.object, `missing artifact for ${name}`);
      return raw;
    };

    const directoryArtifact = await loadArtifact("CommunityDirectoryV3");
    const postsArtifact = await loadArtifact("CommunityPostsV1");

    const deployContract = async (
      artifact: { abi: Abi; bytecode: { object: Hex } },
      args: readonly unknown[],
    ) => {
      const hash = await adminWallet.deployContract({
        abi: artifact.abi,
        bytecode: artifact.bytecode.object,
        args,
      });
      const receipt = await client.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
      assert.ok(receipt.contractAddress);
      return {
        address: receipt.contractAddress.toLowerCase() as Address,
        block: receipt.blockNumber,
      };
    };

    const directory = await deployContract(directoryArtifact, [admin.address]);
    const posts = await deployContract(postsArtifact, [directory.address]);
    const directoryCode = await client.getCode({ address: directory.address });
    assert.equal(keccak256(directoryCode!), directoryV3Build.runtimeCodeHash);

    const writeAdmin = async (functionName: string, args: readonly unknown[]) => {
      const hash = await adminWallet.writeContract({
        address: directory.address,
        abi: directoryArtifact.abi,
        functionName,
        args,
      });
      const receipt = await client.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, "success");
    };

    await writeAdmin("setVerificationRoles", [
      web2Verifier.address,
      namespaceVerifier.address,
      listingAuthority.address,
    ]);
    const startTs = await latestTimestamp();
    await writeAdmin("configureRegistrar", [
      registrar.address,
      startTs + 365n * DAY,
      25n,
      0n,
    ]);
    const postsCode = await client.getCode({ address: posts.address });
    await writeAdmin("admitRegistry", [
      posts.address,
      {
        runtimeCodeHash: keccak256(postsCode!),
        sourceCommit: `0x${"ab".repeat(20)}` as Hex,
        abiSha256: hashText("recheck-test-registry-abi"),
      },
    ]);
    await mineSafe();

    const registerCommunity = async (input: {
      label: string;
      origin: string;
      seed: string;
    }): Promise<Readonly<Web2DirectoryProfile>> => {
      const communityKey = hashText(`community-key:${input.seed}`);
      const profile = validateWeb2Profile({
        schema: "pirate.web2-directory/3",
        chainId: 31337,
        directory: directory.address,
        directoryCodeHash: directoryV3Build.runtimeCodeHash,
        directoryAbiSha256: directoryV3Build.abiSha256,
        sourceCommit: "ab".repeat(20),
        deploymentBlock: directory.block,
        communityKey,
        communityId: directoryInstanceId(31337, communityKey),
        installationId: hashText(`installation:${input.seed}`),
      });
      const config = validateWeb2Configuration(
        {
          schema: "pirate.community-config/4",
          chainId: 31337,
          directory: directory.address,
          communityKey: profile.communityKey,
          communityId: profile.communityId,
          installationId: profile.installationId,
          configurationRevision: 1,
          postsContract: posts.address,
          controller: controller.address.toLowerCase(),
          publisher: publisher.address.toLowerCase(),
          operatorPayments: `0x${"0".repeat(40)}`,
          learningRecords: `0x${"0".repeat(40)}`,
          app: { label: input.label, origin: input.origin },
          feed: { endpoint: `${input.origin}/api/feed`, signingKeyId: `key-${input.seed}` },
          policies: {
            admission: { version: RELEASE_POLICY, sha256: RELEASE_POLICY_HASH },
            moderationSigner: controller.address.toLowerCase(),
          },
          publisherRevocations: [],
        },
        profile,
      );
      const manifestBytes = new TextEncoder().encode(canonical(config));
      const pin = await preparePin(manifestBytes, "application/json");
      ipfsStore.set(pin.uri.slice(7), manifestBytes);
      const regHash = await registrarWallet.writeContract({
        address: directory.address,
        abi: directoryV3Abi,
        functionName: "registerHostedCommunity",
        args: [
          { communityKey: profile.communityKey, installationId: profile.installationId },
          {
            controller: controller.address,
            publisher: publisher.address,
            operatorPayments: `0x${"0".repeat(40)}` as Address,
            learningRecords: `0x${"0".repeat(40)}` as Address,
            sha256Digest: pin.sha256,
            uri: pin.uri,
          },
          hashText(input.origin),
          1n,
        ],
      });
      const regReceipt = await client.waitForTransactionReceipt({ hash: regHash });
      assert.equal(regReceipt.status, "success");

      const listHash = await listingWallet.writeContract({
        address: directory.address,
        abi: directoryV3Abi,
        functionName: "setListed",
        args: [profile.communityId, 0n, true, hashText(`list:${input.seed}`)],
      });
      const listReceipt = await client.waitForTransactionReceipt({ hash: listHash });
      assert.equal(listReceipt.status, "success");
      await mineSafe();
      return profile;
    };

    const readback = async (profile: Readonly<Web2DirectoryProfile>) => {
      const nowTs = await latestTimestamp();
      return readWeb2Community(
        client,
        profile,
        { now: () => nowTs, maxSafeBlockAgeSeconds: 600n },
        ipfsTransport,
      );
    };

    const rawWeb2Writer = createViemWeb2VerifierWritePort(client, web2Wallet);
    const rawHnsWriter = createViemHnsVerifierWritePort(client, hnsWallet);
    const counts = { verifyWeb2: 0, revokeWeb2: 0, attachHns: 0, revokeHns: 0 };

    const web2Writer: Web2VerifierWritePort = {
      address: rawWeb2Writer.address,
      async verifyWeb2(input) {
        counts.verifyWeb2 += 1;
        return rawWeb2Writer.verifyWeb2(input);
      },
      async revokeWeb2(input) {
        counts.revokeWeb2 += 1;
        return rawWeb2Writer.revokeWeb2(input);
      },
    };
    const hnsWriter: HnsVerifierWritePort = {
      address: rawHnsWriter.address,
      async attachHns(input) {
        counts.attachHns += 1;
        return rawHnsWriter.attachHns(input);
      },
      async revokeHns(input) {
        counts.revokeHns += 1;
        return rawHnsWriter.revokeHns(input);
      },
    };

    return {
      rpcUrl,
      rpc,
      client,
      directory: directory.address,
      deploymentBlock: directory.block,
      registry: posts.address,
      accounts: {
        admin, registrar, controller, publisher, web2Verifier, namespaceVerifier, listingAuthority,
      },
      listingWallet,
      web2Writer,
      hnsWriter,
      counts,
      mineSafe,
      advanceTime,
      latestTimestamp,
      registerCommunity,
      readback,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test("2-day Handshake advancement: online auto-renewal vs offline expiry, visitor impact, and recovery", async () => {
  const fx = await startFixture();
  const dualOrigin = "https://dual.community.example";
  const hnsOnlyOrigin = "https://hnsonly.community.example";
  let dualServer: OriginServerHandle | undefined;

  try {
    const dualProfile = await fx.registerCommunity({
      label: "Dual Web2 HNS",
      origin: dualOrigin,
      seed: "dual-hns",
    });
    const hnsOnlyProfile = await fx.registerCommunity({
      label: "HNS Only",
      origin: hnsOnlyOrigin,
      seed: "only-hns",
    });
    dualServer = await startOriginServer(
      makeClientConfigPayload(dualProfile.communityId, dualOrigin),
    );

    let hnsHeight = 100_000n;
    let hnsOnline = true;
    const makeHnsObserver = (tld: string) => async ({
      safeBlockTimestamp,
    }: {
      safeBlockTimestamp: bigint;
    }): Promise<HnsControlProbeResult> => {
      if (!hnsOnline) {
        return { kind: "unavailable", reason: "hns_node_unreachable" };
      }
      hnsHeight += 10n;
      return {
        kind: "verified",
        hnsHeight,
        hnsBlockHash: hashText(`hns-block:${tld}:${hnsHeight}`),
        namespaceId: sharedNamespaceId(tld),
        namespaceAuthorizationHash: hashText(`hns-auth:${tld}`),
        namespaceAuthorizationRevision: 1n,
        observedAt: safeBlockTimestamp,
        evidenceSha256: hashText(`hns-evidence:${tld}:${safeBlockTimestamp}`),
      };
    };

    const store = new MemoryRecheckStateStore();
    const dualTarget = {
      profile: dualProfile,
      web2: { expectedOrigin: dualOrigin, probeOrigin: dualServer.baseUrl },
      hns: { tld: "dualtest", registry: fx.registry, observeHns: makeHnsObserver("dualtest") },
    };
    const hnsOnlyTarget = {
      profile: hnsOnlyProfile,
      hns: { tld: "hnsonly", registry: fx.registry, observeHns: makeHnsObserver("hnsonly") },
    };

    // Initial verification on both communities (Web2 30d + HNS 1d on dual, HNS 1d on hnsOnly).
    const initial = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [dualTarget, hnsOnlyTarget],
      writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
      stateStore: store,
    });
    assert.equal(initial.results[0]!.web2.action, "renewed");
    assert.equal(initial.results[0]!.hns.action, "renewed");
    assert.equal(initial.results[1]!.hns.action, "renewed");
    await fx.mineSafe();

    // Online path: advance +19h, +19h, +12h (total +50h > 2 full days).
    await fx.advanceTime(19n * HOUR);
    const tick1 = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [dualTarget],
      writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
      stateStore: store,
    });
    assert.equal(tick1.results[0]!.hns.action, "renewed");
    await fx.mineSafe();

    await fx.advanceTime(19n * HOUR);
    const tick2 = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [dualTarget],
      writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
      stateStore: store,
    });
    assert.equal(tick2.results[0]!.hns.action, "renewed");
    await fx.mineSafe();

    await fx.advanceTime(12n * HOUR);
    const tick3 = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [dualTarget],
      writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
      stateStore: store,
    });
    assert.equal(tick3.results[0]!.hns.action, "rechecked_ok");
    await fx.mineSafe();

    const dualHnsVerifiedDay2 = await fx.client.readContract({
      address: fx.directory,
      abi: directoryV3Abi,
      functionName: "isHnsVerified",
      args: [dualProfile.communityId],
    });
    const dualDiscoverableDay2 = await fx.client.readContract({
      address: fx.directory,
      abi: directoryV3Abi,
      functionName: "isDiscoverable",
      args: [dualProfile.communityId],
    });
    const dualReadDay2 = await fx.readback(dualProfile);
    assert.equal(dualHnsVerifiedDay2, true);
    assert.equal(dualDiscoverableDay2, true);
    assert.equal(dualReadDay2.eligibility.status, "available");
    if (dualReadDay2.eligibility.status === "available") {
      assert.equal(dualReadDay2.eligibility.hnsVerified, true);
    }

    // Refresh both communities with a fresh 24h HNS lease before entering the offline phase.
    await fx.advanceTime(7n * HOUR);
    const preOffline = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [dualTarget, hnsOnlyTarget],
      writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
      stateStore: store,
      force: true,
    });
    assert.equal(preOffline.results[0]!.hns.action, "renewed");
    assert.equal(preOffline.results[1]!.hns.action, "renewed");
    await fx.mineSafe();

    // Offline path: switch HNS observer to unavailable.
    hnsOnline = false;
    const revokesBefore = fx.counts.revokeHns;

    await fx.advanceTime(12n * HOUR);
    const off12 = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [dualTarget, hnsOnlyTarget],
      writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
      stateStore: store,
    });
    assert.equal(off12.results[0]!.hns.action, "deferred_unavailable");
    assert.equal(off12.results[1]!.hns.action, "deferred_unavailable");
    assert.equal(fx.counts.revokeHns, revokesBefore);

    await fx.advanceTime(8n * HOUR);
    const off20 = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [dualTarget, hnsOnlyTarget],
      writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
      stateStore: store,
    });
    assert.equal(off20.results[0]!.hns.action, "deferred_unavailable");
    assert.equal(off20.results[1]!.hns.action, "deferred_unavailable");
    assert.equal(fx.counts.revokeHns, revokesBefore);
    for (const id of [dualProfile.communityId, hnsOnlyProfile.communityId]) {
      assert.equal(
        await fx.client.readContract({
          address: fx.directory, abi: directoryV3Abi, functionName: "isHnsVerified", args: [id],
        }),
        true,
      );
    }

    // Advance past +48h (total +49h offline).
    await fx.advanceTime(29n * HOUR);
    const off49 = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [dualTarget, hnsOnlyTarget],
      writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
      stateStore: store,
    });
    assert.equal(off49.results[0]!.hns.action, "deferred_unavailable");
    assert.equal(off49.results[1]!.hns.action, "deferred_unavailable");
    assert.equal(fx.counts.revokeHns, revokesBefore);

    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isHnsVerified",
        args: [dualProfile.communityId],
      }),
      false,
    );
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isDiscoverable",
        args: [dualProfile.communityId],
      }),
      true,
    );
    const dualReadOff = await fx.readback(dualProfile);
    assert.equal(dualReadOff.eligibility.status, "available");
    if (dualReadOff.eligibility.status === "available") {
      assert.equal(dualReadOff.eligibility.hnsVerified, false);
      assert.equal(dualReadOff.eligibility.discoverable, true);
    }
    const visitorResponse = await fetch(`${dualServer.baseUrl}/.well-known/pirate-client.json`);
    assert.equal(visitorResponse.status, 200);

    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isHnsVerified",
        args: [hnsOnlyProfile.communityId],
      }),
      false,
    );
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isDiscoverable",
        args: [hnsOnlyProfile.communityId],
      }),
      false,
    );
    const hnsOnlyReadOff = await fx.readback(hnsOnlyProfile);
    assert.equal(hnsOnlyReadOff.eligibility.status, "available");
    if (hnsOnlyReadOff.eligibility.status === "available") {
      assert.equal(hnsOnlyReadOff.eligibility.hnsVerified, false);
      assert.equal(hnsOnlyReadOff.eligibility.discoverable, false);
    }

    // Recovery: bring HNS observer back online after Day 2.
    hnsOnline = true;
    await fx.advanceTime(HOUR);
    const recovery = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [dualTarget, hnsOnlyTarget],
      writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
      stateStore: store,
    });
    assert.equal(recovery.results[0]!.hns.action, "renewed");
    assert.equal(recovery.results[1]!.hns.action, "renewed");
    await fx.mineSafe();

    for (const id of [dualProfile.communityId, hnsOnlyProfile.communityId]) {
      assert.equal(
        await fx.client.readContract({
          address: fx.directory, abi: directoryV3Abi, functionName: "isHnsVerified", args: [id],
        }),
        true,
      );
      assert.equal(
        await fx.client.readContract({
          address: fx.directory, abi: directoryV3Abi, functionName: "isDiscoverable", args: [id],
        }),
        true,
      );
    }
  } finally {
    await dualServer?.close();
    await fx.cleanup();
  }
});

test("31-day Web2 advancement: daily zero-tx checks, pre-expiry auto-renewal, real HTTP offline expiry, and recovery", async () => {
  const fx = await startFixture();
  const onlineOrigin = "https://online.community.example";
  const offlineOrigin = "https://offline.community.example";
  let onlineServer: OriginServerHandle | undefined;
  let offlineServer: OriginServerHandle | undefined;

  try {
    const onlineProfile = await fx.registerCommunity({
      label: "Web2 Online",
      origin: onlineOrigin,
      seed: "web2-online",
    });
    const offlineProfile = await fx.registerCommunity({
      label: "Web2 Offline",
      origin: offlineOrigin,
      seed: "web2-offline",
    });
    onlineServer = await startOriginServer(
      makeClientConfigPayload(onlineProfile.communityId, onlineOrigin),
    );
    offlineServer = await startOriginServer(
      makeClientConfigPayload(offlineProfile.communityId, offlineOrigin),
    );

    const store = new MemoryRecheckStateStore();
    const onlineTarget = {
      profile: onlineProfile,
      web2: { expectedOrigin: onlineOrigin, probeOrigin: onlineServer.baseUrl },
    };
    const offlineTarget = {
      profile: offlineProfile,
      web2: { expectedOrigin: offlineOrigin, probeOrigin: offlineServer.baseUrl },
    };

    // Initial 30-day Web2 verification on onlineProfile.
    const initOnline = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [onlineTarget],
      writers: { web2: fx.web2Writer },
      stateStore: store,
    });
    assert.equal(initOnline.results[0]!.web2.action, "renewed");
    await fx.mineSafe();
    const initialValidUntil = initOnline.results[0]!.web2.validUntil!;
    const verifyCountAfterInit = fx.counts.verifyWeb2;

    // Day 1, Day 10, Day 20: daily checks with ZERO on-chain verifyWeb2 tx.
    for (const deltaDays of [1n, 9n, 10n]) {
      await fx.advanceTime(deltaDays * DAY);
      const tick = await runDirectoryVerificationRecheckTick({
        client: fx.client,
        targets: [onlineTarget],
        writers: { web2: fx.web2Writer },
        stateStore: store,
      });
      assert.equal(tick.results[0]!.web2.action, "rechecked_ok");
      assert.equal(fx.counts.verifyWeb2, verifyCountAfterInit);
    }

    // Day 24 (6 days left <= 7 days renewal window): automatic on-chain renewal.
    await fx.advanceTime(4n * DAY);
    const day24 = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [onlineTarget],
      writers: { web2: fx.web2Writer },
      stateStore: store,
    });
    assert.equal(day24.results[0]!.web2.action, "renewed");
    assert.equal(fx.counts.verifyWeb2, verifyCountAfterInit + 1);
    assert.ok(day24.results[0]!.web2.validUntil! > initialValidUntil + 20n * DAY);
    await fx.mineSafe();

    // Advance past Day 31 (total +32 days from T0): still verified and discoverable.
    await fx.advanceTime(8n * DAY);
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isWeb2Verified",
        args: [onlineProfile.communityId],
      }),
      true,
    );
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isDiscoverable",
        args: [onlineProfile.communityId],
      }),
      true,
    );
    const onlineReadDay32 = await fx.readback(onlineProfile);
    assert.equal(onlineReadDay32.eligibility.status, "available");
    if (onlineReadDay32.eligibility.status === "available") {
      assert.equal(onlineReadDay32.eligibility.web2Verified, true);
      assert.equal(onlineReadDay32.eligibility.discoverable, true);
    }

    // Offline path on second Web2-only community with fresh 30-day lease.
    const initOffline = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [offlineTarget],
      writers: { web2: fx.web2Writer },
      stateStore: store,
    });
    assert.equal(initOffline.results[0]!.web2.action, "renewed");
    await fx.mineSafe();

    // Actually shut down the loopback HTTP origin server (real ECONNREFUSED).
    await offlineServer.close();
    const revokesBefore = fx.counts.revokeWeb2;

    // Day 25 and Day 29: deferred_unavailable, ZERO revokeWeb2, bounded validity still held.
    for (const deltaDays of [25n, 4n]) {
      await fx.advanceTime(deltaDays * DAY);
      const tick = await runDirectoryVerificationRecheckTick({
        client: fx.client,
        targets: [offlineTarget],
        writers: { web2: fx.web2Writer },
        stateStore: store,
      });
      assert.equal(tick.results[0]!.web2.action, "deferred_unavailable");
      assert.equal(fx.counts.revokeWeb2, revokesBefore);
      assert.equal(
        await fx.client.readContract({
          address: fx.directory, abi: directoryV3Abi, functionName: "isWeb2Verified",
          args: [offlineProfile.communityId],
        }),
        true,
      );
      assert.equal(
        await fx.client.readContract({
          address: fx.directory, abi: directoryV3Abi, functionName: "isDiscoverable",
          args: [offlineProfile.communityId],
        }),
        true,
      );
    }

    // Day 31 (+31 days past lease start): natural expiry drops from discovery.
    await fx.advanceTime(2n * DAY);
    const day31Off = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [offlineTarget],
      writers: { web2: fx.web2Writer },
      stateStore: store,
    });
    assert.equal(day31Off.results[0]!.web2.action, "deferred_unavailable");
    assert.equal(fx.counts.revokeWeb2, revokesBefore);
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isWeb2Verified",
        args: [offlineProfile.communityId],
      }),
      false,
    );
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isDiscoverable",
        args: [offlineProfile.communityId],
      }),
      false,
    );
    const offlineReadDay31 = await fx.readback(offlineProfile);
    assert.equal(offlineReadDay31.eligibility.status, "available");
    if (offlineReadDay31.eligibility.status === "available") {
      assert.equal(offlineReadDay31.eligibility.web2Verified, false);
      assert.equal(offlineReadDay31.eligibility.discoverable, false);
    }

    // Recovery: restart origin server on the exact same port.
    await offlineServer.restart();
    const directVisitor = await fetch(`${offlineServer.baseUrl}/.well-known/pirate-client.json`);
    assert.equal(directVisitor.status, 200);

    await fx.advanceTime(DAY);
    const recovered = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [offlineTarget],
      writers: { web2: fx.web2Writer },
      stateStore: store,
    });
    assert.equal(recovered.results[0]!.web2.action, "renewed");
    await fx.mineSafe();

    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isWeb2Verified",
        args: [offlineProfile.communityId],
      }),
      true,
    );
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isDiscoverable",
        args: [offlineProfile.communityId],
      }),
      true,
    );
  } finally {
    await onlineServer?.close();
    await offlineServer?.close();
    await fx.cleanup();
  }
});

test("confirmed loss of control, delisting preservation, track isolation, and runner guards", async () => {
  const fx = await startFixture();
  const lossOrigin = "https://loss.community.example";
  const delistOrigin = "https://delist.community.example";
  const isoOrigin = "https://isolated.community.example";
  let lossServer: OriginServerHandle | undefined;
  let delistServer: OriginServerHandle | undefined;
  let isoServer: OriginServerHandle | undefined;

  try {
    const lossProfile = await fx.registerCommunity({
      label: "Loss Community",
      origin: lossOrigin,
      seed: "loss-case",
    });
    const delistProfile = await fx.registerCommunity({
      label: "Delisted Community",
      origin: delistOrigin,
      seed: "delist-case",
    });
    const isoProfile = await fx.registerCommunity({
      label: "Isolated Tracks",
      origin: isoOrigin,
      seed: "isolation-case",
    });

    lossServer = await startOriginServer(
      makeClientConfigPayload(lossProfile.communityId, lossOrigin),
    );
    delistServer = await startOriginServer(
      makeClientConfigPayload(delistProfile.communityId, delistOrigin),
    );
    isoServer = await startOriginServer(
      makeClientConfigPayload(isoProfile.communityId, isoOrigin),
    );

    const store = new MemoryRecheckStateStore();
    await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        { profile: lossProfile, web2: { expectedOrigin: lossOrigin, probeOrigin: lossServer.baseUrl } },
        { profile: delistProfile, web2: { expectedOrigin: delistOrigin, probeOrigin: delistServer.baseUrl } },
      ],
      writers: { web2: fx.web2Writer },
      stateStore: store,
    });
    await fx.mineSafe();

    // 1. Confirmed loss of control: origin returns HTTP 200 with a DIFFERENT communityId.
    // Default allowAutoRevoke is false: observe loss without revoking on-chain.
    lossServer.setPayload(
      makeClientConfigPayload(hashText("different-community"), lossOrigin),
    );
    await fx.advanceTime(DAY);
    const revokesBeforeLoss = fx.counts.revokeWeb2;
    const observedLossTick = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        { profile: lossProfile, web2: { expectedOrigin: lossOrigin, probeOrigin: lossServer.baseUrl } },
      ],
      writers: { web2: fx.web2Writer },
      stateStore: store,
    });
    assert.equal(observedLossTick.results[0]!.web2.action, "confirmed_loss_observed");
    assert.equal(fx.counts.revokeWeb2, revokesBeforeLoss);
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isWeb2Verified",
        args: [lossProfile.communityId],
      }),
      true,
    );

    // Explicit opt-in allowAutoRevoke: true revokes on-chain.
    const lossTick = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        {
          profile: lossProfile,
          web2: {
            expectedOrigin: lossOrigin,
            probeOrigin: lossServer.baseUrl,
            allowAutoRevoke: true,
          },
        },
      ],
      writers: { web2: fx.web2Writer },
      stateStore: store,
      force: true,
    });
    assert.equal(lossTick.results[0]!.web2.action, "revoked");
    assert.equal(fx.counts.revokeWeb2, revokesBeforeLoss + 1);
    await fx.mineSafe();
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isWeb2Verified",
        args: [lossProfile.communityId],
      }),
      false,
    );
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isDiscoverable",
        args: [lossProfile.communityId],
      }),
      false,
    );

    // 2. Delisted community renewed by verifyWeb2 remains listed === false and isDiscoverable === false.
    const delistTx = await fx.listingWallet.writeContract({
      address: fx.directory,
      abi: directoryV3Abi,
      functionName: "setListed",
      args: [delistProfile.communityId, 1n, false, hashText("operator-delist")],
    });
    await fx.client.waitForTransactionReceipt({ hash: delistTx });
    await fx.advanceTime(25n * DAY);
    const delistTick = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        { profile: delistProfile, web2: { expectedOrigin: delistOrigin, probeOrigin: delistServer.baseUrl } },
      ],
      writers: { web2: fx.web2Writer },
      stateStore: store,
    });
    assert.equal(delistTick.results[0]!.web2.action, "renewed");
    await fx.mineSafe();
    const delistRow = await fx.client.readContract({
      address: fx.directory, abi: directoryV3Abi, functionName: "getCommunity",
      args: [delistProfile.communityId],
    });
    assert.equal(delistRow.listed, false);
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isWeb2Verified",
        args: [delistProfile.communityId],
      }),
      true,
    );
    assert.equal(
      await fx.client.readContract({
        address: fx.directory, abi: directoryV3Abi, functionName: "isDiscoverable",
        args: [delistProfile.communityId],
      }),
      false,
    );

    // 3. Track isolation: HNS failure does not block Web2, and Web2 failure does not block HNS.
    const isoTick1 = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        {
          profile: isoProfile,
          web2: { expectedOrigin: isoOrigin, probeOrigin: isoServer.baseUrl },
          hns: {
            tld: "isotest",
            registry: fx.registry,
            observeHns: async () => {
              throw new Error("hns_observer_crash");
            },
          },
        },
      ],
      writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
      stateStore: store,
    });
    assert.equal(isoTick1.results[0]!.hns.status, "error");
    assert.equal(isoTick1.results[0]!.web2.status, "ok");
    assert.equal(isoTick1.results[0]!.web2.action, "renewed");
    await fx.mineSafe();

    await fx.advanceTime(HOUR);
    const isoTick2 = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        {
          profile: isoProfile,
          web2: {
            expectedOrigin: isoOrigin,
            probeOrigin: isoServer.baseUrl,
            probe: async () => {
              throw new Error("web2_probe_crash");
            },
          },
          hns: {
            tld: "isotest",
            registry: fx.registry,
            observeHns: async ({ safeBlockTimestamp }) => ({
              kind: "verified",
              hnsHeight: 200_000n,
              hnsBlockHash: hashText("iso-hns-block"),
              namespaceId: sharedNamespaceId("isotest"),
              namespaceAuthorizationHash: hashText("iso-hns-auth"),
              namespaceAuthorizationRevision: 1n,
              observedAt: safeBlockTimestamp,
              evidenceSha256: hashText("iso-hns-evidence"),
            }),
          },
        },
      ],
      writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
      stateStore: store,
      force: true,
    });
    assert.equal(isoTick2.results[0]!.web2.status, "error");
    assert.equal(isoTick2.results[0]!.hns.status, "ok");
    assert.equal(isoTick2.results[0]!.hns.action, "renewed");

    // 4. Runner config rejects unsupported chainId and mismatched verifier role address.
    const validRawConfig = {
      schema: DIRECTORY_RECHECK_CONFIG_SCHEMA,
      chainId: 31337,
      rpcUrl: fx.rpcUrl,
      pollIntervalSeconds: 60,
      verifiers: {
        web2SignerAddress: fx.accounts.web2Verifier.address.toLowerCase(),
        hnsSignerAddress: fx.accounts.namespaceVerifier.address.toLowerCase(),
      },
      communities: [
        {
          profile: web2ProfileDocument(isoProfile),
          web2: {
            expectedOrigin: isoOrigin,
            probeOrigin: isoServer.baseUrl,
            validitySeconds: String(MAX_WEB2_VERIFICATION_AGE_SECONDS),
          },
          hns: {
            tld: "isotest",
            registry: fx.registry,
            validitySeconds: String(MAX_HNS_VERIFICATION_AGE_SECONDS),
          },
        },
      ],
    };

    assert.throws(
      () => parseDirectoryRecheckConfig({ ...validRawConfig, chainId: 1 }),
      /unsupported_publication_chain/,
    );
    const badWeb2Config = parseDirectoryRecheckConfig({
      ...validRawConfig,
      verifiers: {
        web2SignerAddress: fx.accounts.controller.address.toLowerCase(),
        hnsSignerAddress: fx.accounts.namespaceVerifier.address.toLowerCase(),
      },
    });
    await assert.rejects(
      () => verifyConfiguredVerifierRoles(fx.client, badWeb2Config),
      /web2_verifier_role_mismatch/,
    );
    const badHnsConfig = parseDirectoryRecheckConfig({
      ...validRawConfig,
      verifiers: {
        web2SignerAddress: fx.accounts.web2Verifier.address.toLowerCase(),
        hnsSignerAddress: fx.accounts.controller.address.toLowerCase(),
      },
    });
    await assert.rejects(
      () => verifyConfiguredVerifierRoles(fx.client, badHnsConfig),
      /hns_verifier_role_mismatch/,
    );

    // 4b. Signer custody checks outside loopback chainId 31337.
    const smallIntKey = `0x${"0".repeat(62)}2a`;
    const repeatedByteKey = `0x${"15".repeat(32)}`;
    const anvilDefaultBytes = mnemonicToAccount(
      "test test test test test test test test test test test junk",
    ).getHdKey().privateKey;
    assert.ok(anvilDefaultBytes, "expected derived Foundry default key bytes");
    const anvilDefaultKey = toHex(anvilDefaultBytes);
    const dedicatedKey = hashText("dedicated-megaeth-test-signer");

    assert.throws(
      () => assertVerifierSignerAllowed(smallIntKey, 6343, "https://rpc.megaeth.example"),
      /public_fixture_signer_refused/,
    );
    assert.throws(
      () => assertVerifierSignerAllowed(repeatedByteKey, 6343, "https://rpc.megaeth.example"),
      /public_fixture_signer_refused/,
    );
    assert.throws(
      () => assertVerifierSignerAllowed(anvilDefaultKey, 6343, "https://rpc.megaeth.example"),
      /public_fixture_signer_refused/,
    );
    assert.throws(
      () => assertVerifierSignerAllowed(repeatedByteKey, 31337, "https://remote-anvil.example"),
      /public_fixture_signer_refused/,
    );
    assert.equal(
      assertVerifierSignerAllowed(dedicatedKey, 6343, "https://rpc.megaeth.example"),
      dedicatedKey,
    );
    assert.equal(
      assertVerifierSignerAllowed(repeatedByteKey, 31337, fx.rpcUrl),
      repeatedByteKey,
    );

    // 4c. Writer-address parity checks in DirectoryVerificationRecheckRunner.runOnce.
    const parsedValidConfig = parseDirectoryRecheckConfig(validRawConfig);
    // A stale symbolic code result must not hide an installed Directory.
    // Warm the client cache too, then advance the chain before checking both roles.
    const tags = new Set<string>();
    const edge = createPublicClient({
      cacheTime: 60_000,
      transport: custom({
        request({ method, params = [] }: { method: string; params?: unknown[] }) {
          if (method === "eth_getCode" && String(params[0]).toLowerCase() === fx.directory.toLowerCase()) {
            if (params[1] === "latest") return Promise.resolve("0x");
            tags.add(String(params[1]));
          }
          if (method === "eth_call" && (params[0] as { to: string }).to.toLowerCase() === fx.directory.toLowerCase()) {
            tags.add(String(params[1]));
          }
          return fx.rpc(method, params);
        },
      }, { retryCount: 0 }),
    });
    await edge.getBlockNumber();
    await fx.mineSafe();
    const head = await fx.client.getBlockNumber({ cacheTime: 0 });
    await verifyConfiguredVerifierRoles(edge, parsedValidConfig);
    assert.deepEqual([...tags], [toHex(head)]);

    const wrongWeb2Runner = new DirectoryVerificationRecheckRunner({
      config: parsedValidConfig,
      client: fx.client,
      writers: {
        web2: { ...fx.web2Writer, address: fx.accounts.controller.address.toLowerCase() as Address },
        hns: fx.hnsWriter,
      },
      stateStore: new MemoryRecheckStateStore(),
    });
    await assert.rejects(() => wrongWeb2Runner.runOnce(), /web2_writer_address_mismatch/);

    const wrongHnsRunner = new DirectoryVerificationRecheckRunner({
      config: parsedValidConfig,
      client: fx.client,
      writers: {
        web2: fx.web2Writer,
        hns: { ...fx.hnsWriter, address: fx.accounts.controller.address.toLowerCase() as Address },
      },
      stateStore: new MemoryRecheckStateStore(),
    });
    await assert.rejects(() => wrongHnsRunner.runOnce(), /hns_writer_address_mismatch/);

    // 5. Worker scheduled() entrypoint executes cleanly against live Anvil.
    let workerTicks = 0;
    const worker = createDirectoryRecheckWorker({
      createRuntime: () => ({
        client: fx.client,
        writers: { web2: fx.web2Writer, hns: fx.hnsWriter },
        stateStore: new MemoryRecheckStateStore(),
        observeHns: async () => ({ kind: "unavailable", reason: "worker_probe_skip" }),
      }),
      onTick: (report) => {
        workerTicks += 1;
        assert.equal(report.results[0]!.web2.status, "ok");
      },
    });
    const pending: Promise<unknown>[] = [];
    await worker.scheduled(
      { cron: "0 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
      { DIRECTORY_RECHECK_CONFIG_JSON: JSON.stringify(validRawConfig) },
      {
        waitUntil(p: Promise<unknown>) {
          pending.push(p);
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext,
    );
    await Promise.all(pending);
    assert.equal(workerTicks, 1);
  } finally {
    await lossServer?.close();
    await delistServer?.close();
    await isoServer?.close();
    await fx.cleanup();
  }
});

test("G6 hardening: config mismatch guard, atomic JSON store, HNS observer factory, and community enumeration", async () => {
  const fx = await startFixture();
  const web2Origin = "https://hardened.community.example";
  const secondOrigin = "https://second.community.example";
  let web2Server: OriginServerHandle | undefined;
  let tempDir: string | undefined;

  try {
    const profileA = await fx.registerCommunity({
      label: "Hardened Community A",
      origin: web2Origin,
      seed: "hardened-a",
    });
    const profileB = await fx.registerCommunity({
      label: "Hardened Community B",
      origin: secondOrigin,
      seed: "hardened-b",
    });
    web2Server = await startOriginServer(
      makeClientConfigPayload(profileA.communityId, web2Origin),
    );

    const store = new MemoryRecheckStateStore();
    const initWeb2 = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        {
          profile: profileA,
          web2: { expectedOrigin: web2Origin, probeOrigin: web2Server.baseUrl },
        },
      ],
      writers: { web2: fx.web2Writer },
      stateStore: store,
    });
    assert.equal(initWeb2.results[0]!.web2.action, "renewed");
    await fx.mineSafe();

    // 1. On-chain getOrigin vs expectedOrigin mismatch: never probes, never verifies, never revokes.
    let probeCalls = 0;
    const verifyBeforeMismatch = fx.counts.verifyWeb2;
    const revokeBeforeMismatch = fx.counts.revokeWeb2;
    const mismatchTick = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        {
          profile: profileA,
          web2: {
            expectedOrigin: "https://misconfigured.community.example",
            probeOrigin: web2Server.baseUrl,
            allowAutoRevoke: true,
            probe: async () => {
              probeCalls += 1;
              return {
                kind: "confirmed_loss",
                reason: "should_never_run",
                reasonSha256: hashText("should_never_run"),
              };
            },
          },
        },
      ],
      writers: { web2: fx.web2Writer },
      stateStore: store,
      force: true,
      allowAutoRevoke: true,
    });
    assert.equal(mismatchTick.results[0]!.web2.action, "deferred_config_mismatch");
    assert.equal(mismatchTick.results[0]!.web2.reason, "config_origin_hash_mismatch");
    assert.equal(probeCalls, 0);
    assert.equal(fx.counts.verifyWeb2, verifyBeforeMismatch);
    assert.equal(fx.counts.revokeWeb2, revokeBeforeMismatch);
    assert.equal(
      await fx.client.readContract({
        address: fx.directory,
        abi: directoryV3Abi,
        functionName: "isWeb2Verified",
        args: [profileA.communityId],
      }),
      true,
    );

    // 2. Atomic JSON file state store: concurrent writes, fresh reload, zero leftover temp files.
    tempDir = await mkdtemp(join(tmpdir(), "pirate-recheck-store-"));
    const stateFile = join(tempDir, "recheck-state.json");
    const fileStore = createJsonFileRecheckStateStore(stateFile);
    await Promise.all([
      fileStore.set({
        communityId: profileA.communityId,
        track: "web2",
        lastCheckedAt: 100n,
        nextDueAt: 200n,
        consecutiveUnavailable: 0,
        lastAction: "confirmed_loss_observed",
        lastReason: "confirmed_loss:canonical_origin_mismatch",
      }),
      fileStore.set({
        communityId: profileA.communityId,
        track: "hns",
        lastCheckedAt: 101n,
        nextDueAt: 201n,
        consecutiveUnavailable: 1,
        lastAction: "deferred_unavailable",
        lastReason: "hsd_not_synced",
      }),
      fileStore.set({
        communityId: profileB.communityId,
        track: "web2",
        lastCheckedAt: 102n,
        nextDueAt: 202n,
        consecutiveUnavailable: 0,
        lastAction: "deferred_config_mismatch",
        lastReason: "config_origin_hash_mismatch",
      }),
    ]);
    const dirEntries = await readdir(tempDir);
    assert.deepEqual(dirEntries, ["recheck-state.json"]);
    const reloadedStore = createJsonFileRecheckStateStore(stateFile);
    const reloadedAWeb2 = await reloadedStore.get(profileA.communityId, "web2");
    const reloadedAHns = await reloadedStore.get(profileA.communityId, "hns");
    const reloadedBWeb2 = await reloadedStore.get(profileB.communityId, "web2");
    assert.equal(reloadedAWeb2?.lastAction, "confirmed_loss_observed");
    assert.equal(reloadedAHns?.lastAction, "deferred_unavailable");
    assert.equal(reloadedBWeb2?.lastAction, "deferred_config_mismatch");

    // 3. Concrete createHnsControlObserver against real Anvil CommunityDirectoryV3.
    let parentState: HnsParentObservationLike = {
      synced: false,
      rootExists: true,
      nameState: "CLOSED",
      chainHeight: 150_000,
      bestBlockHash: hashText("hns-parent-tip-1").slice(2),
      dsRecords: [
        { keyTag: 4242, algorithm: 13, digestType: 2, digest: "abcd" },
      ],
    };
    const hnsObserver = createHnsControlObserver({
      client: fx.client,
      observeParent: async () => parentState,
      readNamespaceAuthorization: async () => ({
        active: true,
        authorizationHash: hashText("hns-ns-auth-1"),
        authorizationRevision: 1n,
        expectedDsKeyTags: [4242],
      }),
    });

    // (a) Unadmitted registry -> unavailable (hns_registry_not_admitted).
    const unadmittedRegistry = fx.accounts.controller.address.toLowerCase() as Address;
    const unadmittedTick = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        {
          profile: profileA,
          hns: { tld: "hardened", registry: unadmittedRegistry, observeHns: hnsObserver },
        },
      ],
      writers: { hns: fx.hnsWriter },
      stateStore: store,
      force: true,
    });
    assert.equal(unadmittedTick.results[0]!.hns.action, "deferred_unavailable");
    assert.equal(unadmittedTick.results[0]!.hns.reason, "hns_registry_not_admitted");

    // (b) Admitted registry + unsynced hsd -> unavailable (hsd_not_synced).
    const unsyncedTick = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        {
          profile: profileA,
          hns: { tld: "hardened", registry: fx.registry, observeHns: hnsObserver },
        },
      ],
      writers: { hns: fx.hnsWriter },
      stateStore: store,
      force: true,
    });
    assert.equal(unsyncedTick.results[0]!.hns.action, "deferred_unavailable");
    assert.equal(unsyncedTick.results[0]!.hns.reason, "hsd_not_synced");

    // (c) Admitted registry + synced hsd + active auth -> verified & real attachHns succeeds.
    parentState = { ...parentState, synced: true };
    const attachedTick = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        {
          profile: profileA,
          hns: { tld: "hardened", registry: fx.registry, observeHns: hnsObserver },
        },
      ],
      writers: { hns: fx.hnsWriter },
      stateStore: store,
      force: true,
    });
    assert.equal(attachedTick.results[0]!.hns.action, "renewed");
    await fx.mineSafe();
    assert.equal(
      await fx.client.readContract({
        address: fx.directory,
        abi: directoryV3Abi,
        functionName: "isHnsVerified",
        args: [profileA.communityId],
      }),
      true,
    );

    // (d) nameState !== "CLOSED" -> confirmed_loss_observed by default (zero revokeHns),
    // then explicit allowAutoRevoke: true -> revoked on-chain.
    parentState = { ...parentState, rootExists: false, nameState: "REVOKE" };
    await fx.advanceTime(HOUR);
    const hnsRevokesBefore = fx.counts.revokeHns;
    const hnsObservedLoss = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        {
          profile: profileA,
          hns: { tld: "hardened", registry: fx.registry, observeHns: hnsObserver },
        },
      ],
      writers: { hns: fx.hnsWriter },
      stateStore: store,
      force: true,
    });
    assert.equal(hnsObservedLoss.results[0]!.hns.action, "confirmed_loss_observed");
    assert.equal(fx.counts.revokeHns, hnsRevokesBefore);
    assert.equal(
      await fx.client.readContract({
        address: fx.directory,
        abi: directoryV3Abi,
        functionName: "isHnsVerified",
        args: [profileA.communityId],
      }),
      true,
    );

    const hnsRevoked = await runDirectoryVerificationRecheckTick({
      client: fx.client,
      targets: [
        {
          profile: profileA,
          hns: {
            tld: "hardened",
            registry: fx.registry,
            observeHns: hnsObserver,
            allowAutoRevoke: true,
          },
        },
      ],
      writers: { hns: fx.hnsWriter },
      stateStore: store,
      force: true,
    });
    assert.equal(hnsRevoked.results[0]!.hns.action, "revoked");
    assert.equal(fx.counts.revokeHns, hnsRevokesBefore + 1);
    await fx.mineSafe();
    assert.equal(
      await fx.client.readContract({
        address: fx.directory,
        abi: directoryV3Abi,
        functionName: "isHnsVerified",
        args: [profileA.communityId],
      }),
      false,
    );

    // 4. enumerateDirectoryCommunityIds & buildDirectoryRecheckConfig.
    const enumerated = await enumerateDirectoryCommunityIds(fx.client, {
      directory: fx.directory,
      deploymentBlock: fx.deploymentBlock,
      chunkSize: 2n,
    });
    assert.equal(enumerated.length, 2);
    assert.deepEqual(
      enumerated.map((row) => row.communityId).sort(),
      [profileA.communityId, profileB.communityId].sort(),
    );
    const foundA = enumerated.find((row) => row.communityId === profileA.communityId);
    assert.equal(foundA?.communityKey, profileA.communityKey);
    assert.equal(foundA?.installationId, profileA.installationId);

    const builtConfig = buildDirectoryRecheckConfig({
      chainId: 31337,
      rpcUrl: fx.rpcUrl,
      stateFilePath: stateFile,
      verifiers: {
        web2SignerAddress: fx.accounts.web2Verifier.address.toLowerCase() as Address,
        hnsSignerAddress: fx.accounts.namespaceVerifier.address.toLowerCase() as Address,
      },
      communities: [
        {
          profile: profileA,
          web2: { expectedOrigin: web2Origin, probeOrigin: web2Server.baseUrl },
          hns: { tld: "hardened", registry: fx.registry },
        },
      ],
    });
    const parsedBuilt = parseDirectoryRecheckConfig(JSON.parse(JSON.stringify(builtConfig)));
    assert.equal(parsedBuilt.communities[0]!.web2?.allowAutoRevoke, false);
    assert.equal(parsedBuilt.communities[0]!.hns?.allowAutoRevoke, false);
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
    await web2Server?.close();
    await fx.cleanup();
  }
});
