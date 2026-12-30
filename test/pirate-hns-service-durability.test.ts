// Focused regression tests for HNS service durability fixes:
//  1. Symlink-safe isMainEntrypoint detection and actual Node execution through symlinked release paths.
//  2. Concise structured HTTP 5xx error logging in the claim server with zero secret/token/header leaks.
//  3. Bounded transient RPC retries in PinnedV4Reader (retry -> success, exhaustion/latency bound,
//     and fail-closed no-retry on semantic/contract/verification mismatches).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  encodeDeployData,
  encodeFunctionData,
  encodeFunctionResult,
  getContractAddress,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { sharedNamespaceIdFor, V4RegistryError } from "../packages/community-names/v4-codec.ts";
import {
  PinnedV4Reader,
  sharedRegistryV4Abi,
  sharedRegistryV4Build,
  sharedRegistryV4InitCode,
  sharedSourceSha256V4,
  v4RegistryArtifact,
  verifySharedSourceV4,
  type SharedRegistrySourceV4,
  type V4RpcRetryOptions,
} from "../packages/community-names/v4-source.ts";
import {
  isMainEntrypoint as isClaimServerMain,
  signEd25519ClaimAuthToken,
  startPirateNameClaimServer,
  type PirateClaimServerConfig,
} from "../services/pirate-name-claim-server.ts";
import { isMainEntrypoint as isZoneSyncMain } from "../services/pirate-zone-sync-runner.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLAIM_SERVER_SCRIPT = fileURLToPath(new URL("../services/pirate-name-claim-server.ts", import.meta.url));
const ZONE_SYNC_SCRIPT = fileURLToPath(new URL("../services/pirate-zone-sync-runner.ts", import.meta.url));
const TEST_MNEMONIC = "test test test test test test test test test test test junk";

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR ?? "/media/t42/codedrive/Code/pirate-scratch/tmp";
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

async function startMockJsonRpcServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: { id?: unknown; method: string; params?: unknown[] }) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    let parsed: { id?: unknown; method: string; params?: unknown[] } = { method: "" };
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof parsed;
    } catch {}
    await handler(req, res, parsed);
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.closeAllConnections();
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

function makeSyntheticV4Source(): {
  source: SharedRegistrySourceV4;
  expectedSourceSha256: string;
  deployer: Address;
  deployCalldata: Hex;
} {
  const accounts = Array.from({ length: 6 }, (_, addressIndex) => mnemonicToAccount(TEST_MNEMONIC, { addressIndex }));
  const [admin, paymentTokenAcc, treasury, deployerAcc, checkerAcc] = accounts;
  const registry = getContractAddress({ from: deployerAcc!.address, nonce: 0n });
  const checkers = [checkerAcc!.address];
  const threshold = 1;
  const deployCalldata = encodeDeployData({
    abi: sharedRegistryV4Abi,
    bytecode: sharedRegistryV4InitCode,
    args: [admin!.address, paymentTokenAcc!.address, treasury!.address, checkers, threshold],
  });
  const source: SharedRegistrySourceV4 = {
    schema: "pirate.shared-registry-source/5",
    protocolVersion: 5,
    sourceCommit: v4RegistryArtifact.provenance.commit,
    sourceSha256: sharedRegistryV4Build.sourceSha256,
    abiSha256: sharedRegistryV4Build.abiSha256,
    chainId: 31337,
    registry,
    runtimeCodeHash: keccak256("0x60006000"),
    deployment: {
      blockNumber: "1",
      blockHash: `0x${"11".repeat(32)}` as Hex,
      transactionHash: `0x${"22".repeat(32)}` as Hex,
    },
    constructor: {
      admin: admin!.address,
      paymentToken: paymentTokenAcc!.address,
      treasury: treasury!.address,
      checkers,
      threshold,
    },
  };
  return {
    source,
    expectedSourceSha256: sharedSourceSha256V4(source),
    deployer: deployerAcc!.address,
    deployCalldata,
  };
}

test("isMainEntrypoint resolves symlinks cleanly and CLI runs through a symlinked release directory", () => {
  const tmpDir = makeTempDir("pirate-hns-symlink-main-");
  try {
    const currentReleaseLink = join(tmpDir, "current");
    symlinkSync(REPO_ROOT, currentReleaseLink, "dir");

    const claimViaDirSymlink = join(currentReleaseLink, "services", "pirate-name-claim-server.ts");
    const zoneViaDirSymlink = join(currentReleaseLink, "services", "pirate-zone-sync-runner.ts");
    const claimDirectFileSymlink = join(tmpDir, "claim-server-entry.ts");
    symlinkSync(CLAIM_SERVER_SCRIPT, claimDirectFileSymlink, "file");

    const claimModuleUrl = pathToFileURL(CLAIM_SERVER_SCRIPT).href;
    const zoneModuleUrl = pathToFileURL(ZONE_SYNC_SCRIPT).href;

    assert.equal(isClaimServerMain(CLAIM_SERVER_SCRIPT, claimModuleUrl), true);
    assert.equal(isClaimServerMain(claimViaDirSymlink, claimModuleUrl), true);
    assert.equal(isClaimServerMain(claimDirectFileSymlink, claimModuleUrl), true);
    assert.equal(isClaimServerMain(ZONE_SYNC_SCRIPT, claimModuleUrl), false);
    assert.equal(isClaimServerMain(undefined, claimModuleUrl), false);
    assert.equal(isClaimServerMain("", claimModuleUrl), false);
    assert.equal(isClaimServerMain(join(tmpDir, "does-not-exist.ts"), claimModuleUrl), false);

    assert.equal(isZoneSyncMain(ZONE_SYNC_SCRIPT, zoneModuleUrl), true);
    assert.equal(isZoneSyncMain(zoneViaDirSymlink, zoneModuleUrl), true);
    assert.equal(isZoneSyncMain(CLAIM_SERVER_SCRIPT, zoneModuleUrl), false);
    assert.equal(isZoneSyncMain(undefined, zoneModuleUrl), false);
    assert.equal(isZoneSyncMain("", zoneModuleUrl), false);
    assert.equal(isZoneSyncMain(join(tmpDir, "missing-runner.ts"), zoneModuleUrl), false);

    const cleanEnv = { ...process.env };
    delete cleanEnv.PIRATE_CLAIM_CONFIG_PATH;
    delete cleanEnv.PIRATE_ZONE_SYNC_CONFIG_PATH;

    // Exercise actual Node entrypoint execution via `<tmpDir>/current/services/...` symlink (mirrors /opt/pirate-names/current).
    const claimRun = spawnSync(process.execPath, [claimViaDirSymlink], {
      cwd: currentReleaseLink,
      env: cleanEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(claimRun.error, undefined);
    assert.equal(claimRun.status, 1, `expected CLI usage exit code 1 via symlink, got ${claimRun.status}`);
    assert.match(claimRun.stderr, /usage: node services\/pirate-name-claim-server\.ts --config/);

    const claimRelativeRun = spawnSync(process.execPath, ["services/pirate-name-claim-server.ts"], {
      cwd: currentReleaseLink,
      env: cleanEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(claimRelativeRun.error, undefined);
    assert.equal(claimRelativeRun.status, 1);
    assert.match(claimRelativeRun.stderr, /usage: node services\/pirate-name-claim-server\.ts --config/);

    const zoneRun = spawnSync(process.execPath, [zoneViaDirSymlink], {
      cwd: currentReleaseLink,
      env: cleanEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(zoneRun.error, undefined);
    assert.equal(zoneRun.status, 1, `expected CLI usage exit code 1 via symlink, got ${zoneRun.status}`);
    assert.match(zoneRun.stderr, /usage: node services\/pirate-zone-sync-runner\.ts --config/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Claim server logs one concise structured JSON line per HTTP 5xx without leaking bearer tokens or secrets", async () => {
  const { source, expectedSourceSha256 } = makeSyntheticV4Source();
  const issuer = generateKeyPairSync("ed25519");
  const issuerPubPem = issuer.publicKey.export({ type: "spki", format: "pem" }).toString();
  const issuerPrivPem = issuer.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const communityId = keccak256(stringToHex("durability-5xx-log-community"));
  const audience = "pirate-name-claim-service:pirate";
  const recipient = mnemonicToAccount(TEST_MNEMONIC, { addressIndex: 8 }).address;
  const grantSignerPrivateKey = `0x${"33".repeat(32)}` as Hex;
  const submitterPrivateKey = `0x${"44".repeat(32)}` as Hex;

  const nowSec = Math.floor(Date.now() / 1000);
  const bearerToken = await signEd25519ClaimAuthToken(
    issuerPrivPem,
    {
      iss: "launch-community",
      aud: audience,
      communityId,
      subjectId: "member-durability-01",
      recipient,
      iat: nowSec,
      exp: nowSec + 120,
    },
    "k1",
  );

  const secretRpcMessage = `upstream rpc secret-rpc-key-9999 token=${bearerToken}`;
  let failMode: "rpc_error" | "unexpected" = "rpc_error";
  const loggedLines: string[] = [];

  const config: PirateClaimServerConfig = {
    host: "127.0.0.1",
    port: 0,
    tld: "pirate",
    sqlitePath: ":memory:",
    rpcUrl: "http://127.0.0.1:1",
    source,
    expectedSourceSha256,
    maxSourceAgeSeconds: 300,
    authorization: {
      namespaceId: sharedNamespaceIdFor("pirate"),
      communityId,
      installationId: keccak256(stringToHex("durability-5xx-installation")),
      controller: mnemonicToAccount(TEST_MNEMONIC, { addressIndex: 0 }).address,
      namespaceAuthorizationHash: keccak256(stringToHex("durability-5xx-auth")),
      namespaceAuthorizationRevision: 1n,
      evidenceHash: keccak256(stringToHex("durability-5xx-evidence")),
    },
    timing: { signingMarginSeconds: 30, inclusionMarginSeconds: 30 },
    gas: {
      gasLimit: 500_000n,
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 1_000_000n,
      budgetBucket: keccak256(stringToHex("durability-5xx-budget")),
      budgetLimitWei: 10_000_000_000_000_000n,
    },
    grantSignerPrivateKey,
    submitterPrivateKey,
    auth: {
      audience,
      maxTokenLifetimeSeconds: 300,
      clockSkewSeconds: 30,
      issuers: [{ issuer: "launch-community", keyId: "k1", communityId, publicKeyPem: issuerPubPem }],
    },
    suggestMaxAttempts: 4,
  };

  const running = await startPirateNameClaimServer({
    config,
    proofs: {
      async verifyNamespace() {
        throw new V4RegistryError("authority_stale", `proof failed ${secretRpcMessage}`);
      },
      async verifyScope() {
        throw new V4RegistryError("authority_stale", `scope failed ${secretRpcMessage}`);
      },
    },
    sourceOptions: async () => {
      if (failMode === "rpc_error") {
        throw new V4RegistryError("rpc_error", secretRpcMessage);
      }
      throw new Error(`unexpected crash ${secretRpcMessage}`);
    },
    logError: (line) => {
      loggedLines.push(line);
    },
    startIndexerOnLaunch: false,
    indexerIntervalSeconds: 0,
  });

  try {
    // 2xx and 4xx responses must emit zero 5xx error lines.
    const healthRes = await fetch(`${running.url}/healthz`);
    assert.equal(healthRes.status, 200);
    const unauthRes = await fetch(`${running.url}/api/pirate-names/quote?label=alpha1234`);
    assert.equal(unauthRes.status, 401);
    const notFoundRes = await fetch(`${running.url}/no-such-route`);
    assert.equal(notFoundRes.status, 404);
    assert.equal(loggedLines.length, 0);

    // 503 response on /api/pirate-names/quote emits one structured JSON line with code/route/status only.
    const quoteRes = await fetch(`${running.url}/api/pirate-names/quote?label=alpha1234&token=query-secret-leak`, {
      headers: {
        authorization: `Bearer ${bearerToken}`,
        "x-api-key": "private-header-secret-leak",
        cookie: "session=private-cookie-leak",
      },
    });
    assert.equal(quoteRes.status, 503);
    assert.equal(loggedLines.length, 1);

    const line1 = loggedLines[0]!;
    const parsed1 = JSON.parse(line1) as Record<string, unknown>;
    assert.deepEqual(parsed1, {
      event: "claim_server_http_5xx",
      route: "/api/pirate-names/quote",
      status: 503,
      code: "rpc_error",
    });
    for (const forbidden of [
      bearerToken,
      bearerToken.slice(0, 16),
      "private-header-secret-leak",
      "private-cookie-leak",
      "query-secret-leak",
      "secret-rpc-key-9999",
      grantSignerPrivateKey,
      submitterPrivateKey,
      "authorization",
    ]) {
      assert.equal(line1.includes(forbidden), false, `5xx log line leaked forbidden value: ${forbidden}`);
    }

    // Unexpected thrown error maps to 503 service_unavailable and logs only the canonical route/status/code.
    failMode = "unexpected";
    const suggestRes = await fetch(`${running.url}/api/pirate-names/suggest`, {
      headers: {
        authorization: `Bearer ${bearerToken}`,
        "x-api-key": "private-header-secret-leak",
      },
    });
    assert.equal(suggestRes.status, 503);
    assert.equal(loggedLines.length, 2);
    assert.deepEqual(JSON.parse(loggedLines[1]!), {
      event: "claim_server_http_5xx",
      route: "/api/pirate-names/suggest",
      status: 503,
      code: "service_unavailable",
    });
    assert.equal(loggedLines[1]!.includes(bearerToken), false);
    assert.equal(loggedLines[1]!.includes("secret-rpc-key-9999"), false);
  } finally {
    await running.close();
  }

  // Verify default console.error wiring emits the same concise structured line when logError is omitted.
  const consoleLines: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    consoleLines.push(args.map(String).join(" "));
  };
  const defaultLogServer = await startPirateNameClaimServer({
    config,
    proofs: {
      async verifyNamespace() {
        throw new V4RegistryError("authority_stale", "default logger test");
      },
      async verifyScope() {
        throw new V4RegistryError("authority_stale", "default logger test");
      },
    },
    sourceOptions: async () => {
      throw new V4RegistryError("rpc_error", secretRpcMessage);
    },
    startIndexerOnLaunch: false,
    indexerIntervalSeconds: 0,
  });
  try {
    const res = await fetch(`${defaultLogServer.url}/api/pirate-names/quote?label=alpha1234`, {
      headers: { authorization: `Bearer ${bearerToken}` },
    });
    assert.equal(res.status, 503);
    assert.equal(consoleLines.length, 1);
    assert.deepEqual(JSON.parse(consoleLines[0]!), {
      event: "claim_server_http_5xx",
      route: "/api/pirate-names/quote",
      status: 503,
      code: "rpc_error",
    });
    assert.equal(consoleLines[0]!.includes(bearerToken), false);
    assert.equal(consoleLines[0]!.includes("secret-rpc-key-9999"), false);
  } finally {
    console.error = originalConsoleError;
    await defaultLogServer.close();
  }
});

test("PinnedV4Reader retries transient 5xx, socket reset, and timeout errors and succeeds", async () => {
  const counts = new Map<string, number>();
  const bump = (method: string) => {
    const next = (counts.get(method) ?? 0) + 1;
    counts.set(method, next);
    return next;
  };
  const safeBlock = {
    number: "0x10",
    hash: `0x${"aa".repeat(32)}`,
    timestamp: "0x69380000",
  };
  const versionEncoded = encodeFunctionResult({
    abi: sharedRegistryV4Abi,
    functionName: "PROTOCOL_VERSION",
    result: 4,
  });

  const rpc = await startMockJsonRpcServer((req, res, body) => {
    const n = bump(body.method);
    if (body.method === "eth_chainId") {
      if (n <= 2) {
        res.writeHead(503, { "content-type": "text/plain" }).end("service unavailable");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x7a69" }),
      );
      return;
    }
    if (body.method === "eth_getBlockByNumber") {
      if (n === 1) {
        res.writeHead(502, { "content-type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32603, message: "bad gateway" } }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: safeBlock }),
      );
      return;
    }
    if (body.method === "eth_getCode") {
      if (n === 1) {
        // Simulate abrupt transport reset.
        req.socket.destroy();
        return;
      }
      if (n === 2) {
        // Simulate transient hang exceeding per-attempt timeout.
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { "content-type": "application/json" }).end(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x6000" }),
            );
          }
        }, 400).unref();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x6000" }),
      );
      return;
    }
    if (body.method === "eth_call") {
      if (n === 1) {
        res.writeHead(429, { "content-type": "text/plain" }).end("rate limited");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: versionEncoded }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  const retryOpts: V4RpcRetryOptions = {
    maxRetries: 2,
    attemptTimeoutMs: 120,
    initialBackoffMs: 15,
    maxBackoffMs: 40,
    maxTotalMs: 1_500,
  };

  try {
    const reader = await PinnedV4Reader.open(rpc.url, "safe", 31337n, retryOpts);
    assert.equal(reader.block.number, 16n);
    assert.equal(counts.get("eth_chainId"), 3);
    assert.equal(counts.get("eth_getBlockByNumber"), 2);

    const code = await reader.getCode("0x0000000000000000000000000000000000000001");
    assert.equal(code, "0x6000");
    assert.equal(counts.get("eth_getCode"), 3);

    const version = await reader.read(
      "0x0000000000000000000000000000000000000001",
      sharedRegistryV4Abi,
      "PROTOCOL_VERSION",
    );
    assert.equal(version, 4);
    assert.equal(counts.get("eth_call"), 2);
  } finally {
    await rpc.close();
  }
});

test("PinnedV4Reader stops cleanly on retry exhaustion and enforces maxTotalMs latency bound", async () => {
  let getCodeCalls = 0;
  let mode: "always_503" | "always_hang" = "always_503";
  const safeBlock = {
    number: "0x10",
    hash: `0x${"bb".repeat(32)}`,
    timestamp: "0x69380000",
  };

  const rpc = await startMockJsonRpcServer((_req, res, body) => {
    if (body.method === "eth_chainId") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x7a69" }),
      );
      return;
    }
    if (body.method === "eth_getBlockByNumber") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: safeBlock }),
      );
      return;
    }
    if (body.method === "eth_getCode") {
      getCodeCalls += 1;
      if (mode === "always_503") {
        res.writeHead(503, { "content-type": "text/plain" }).end("upstream down");
        return;
      }
      setTimeout(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: "0x6000" }),
          );
        }
      }, 2_000).unref();
      return;
    }
    res.writeHead(404).end();
  });

  try {
    const reader503 = await PinnedV4Reader.open(rpc.url, "safe", 31337n, {
      maxRetries: 2,
      attemptTimeoutMs: 200,
      initialBackoffMs: 15,
      maxBackoffMs: 40,
      maxTotalMs: 2_000,
    });
    await assert.rejects(
      () => reader503.getCode("0x0000000000000000000000000000000000000001"),
      (err: unknown) => err instanceof V4RegistryError && err.code === "rpc_error",
    );
    assert.equal(getCodeCalls, 3, "expected 1 initial attempt + 2 retries");

    mode = "always_hang";
    getCodeCalls = 0;
    const readerTimeout = await PinnedV4Reader.open(rpc.url, "safe", 31337n, {
      maxRetries: 3,
      attemptTimeoutMs: 120,
      initialBackoffMs: 20,
      maxBackoffMs: 50,
      maxTotalMs: 260,
    });
    const startedMs = Date.now();
    await assert.rejects(
      () => readerTimeout.getCode("0x0000000000000000000000000000000000000001"),
      (err: unknown) => err instanceof V4RegistryError && err.code === "rpc_error",
    );
    const elapsedMs = Date.now() - startedMs;
    assert.ok(elapsedMs < 650, `expected bounded latency near maxTotalMs=260ms, got ${elapsedMs}ms`);
    assert.ok(getCodeCalls >= 1 && getCodeCalls <= 3, `expected bounded hang attempts (1..3), got ${getCodeCalls}`);
  } finally {
    await rpc.close();
  }
});

test("PinnedV4Reader and verifySharedSourceV4 do not retry semantic errors or verification mismatches", async () => {
  const { source, expectedSourceSha256, deployer, deployCalldata } = makeSyntheticV4Source();
  const counts = new Map<string, number>();
  const bump = (method: string) => {
    const next = (counts.get(method) ?? 0) + 1;
    counts.set(method, next);
    return next;
  };
  let scenario: "chain_mismatch" | "rpc_unsupported" | "contract_revert" | "http_403" | "code_mismatch" =
    "chain_mismatch";

  const safeBlock = {
    number: "0x10",
    hash: `0x${"cc".repeat(32)}`,
    timestamp: "0x69380000",
    parentHash: `0x${"00".repeat(32)}`,
    nonce: "0x0000000000000000",
    sha3Uncles: `0x${"00".repeat(32)}`,
    logsBloom: `0x${"00".repeat(256)}`,
    transactionsRoot: `0x${"00".repeat(32)}`,
    stateRoot: `0x${"00".repeat(32)}`,
    receiptsRoot: `0x${"00".repeat(32)}`,
    miner: "0x0000000000000000000000000000000000000000",
    difficulty: "0x0",
    totalDifficulty: "0x0",
    extraData: "0x",
    size: "0x100",
    gasLimit: "0x1000000",
    gasUsed: "0x0",
    transactions: [],
    uncles: [],
  };
  const deployBlock = {
    ...safeBlock,
    number: "0x1",
    hash: source.deployment.blockHash,
  };
  const deployTx = {
    hash: source.deployment.transactionHash,
    nonce: "0x0",
    blockHash: source.deployment.blockHash,
    blockNumber: "0x1",
    transactionIndex: "0x0",
    from: deployer,
    to: null,
    value: "0x0",
    gas: "0x100000",
    gasPrice: "0x1",
    input: deployCalldata,
    type: "0x2",
  };
  const deployReceipt = {
    transactionHash: source.deployment.transactionHash,
    transactionIndex: "0x0",
    blockHash: source.deployment.blockHash,
    blockNumber: "0x1",
    from: deployer,
    to: null,
    cumulativeGasUsed: "0x5208",
    gasUsed: "0x5208",
    contractAddress: source.registry,
    logs: [],
    logsBloom: `0x${"00".repeat(256)}`,
    status: "0x1",
    effectiveGasPrice: "0x1",
    type: "0x2",
  };
  const paymentTokenCalldata = encodeFunctionData({
    abi: sharedRegistryV4Abi,
    functionName: "paymentToken",
  });
  const versionEncoded = encodeFunctionResult({
    abi: sharedRegistryV4Abi,
    functionName: "PROTOCOL_VERSION",
    result: 4,
  });
  const paymentTokenEncoded = encodeFunctionResult({
    abi: sharedRegistryV4Abi,
    functionName: "paymentToken",
    result: source.constructor.paymentToken,
  });

  const rpc = await startMockJsonRpcServer((_req, res, body) => {
    bump(body.method);
    const ok = (result: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result }),
      );
    const rpcErr = (code: number, message: string) =>
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code, message } }),
      );

    if (body.method === "eth_chainId") {
      ok(scenario === "chain_mismatch" ? "0x1" : "0x7a69");
      return;
    }
    if (body.method === "eth_getBlockByNumber") {
      const requested = body.params?.[0];
      const includeTransactions = body.params?.[1] === true;
      ok(
        requested === "0x1"
          ? {
              ...deployBlock,
              transactions: includeTransactions ? [deployTx] : [deployTx.hash],
            }
          : safeBlock,
      );
      return;
    }
    if (body.method === "eth_getCode") {
      if (scenario === "rpc_unsupported") {
        rpcErr(-32602, "invalid params: requireCanonical unsupported");
        return;
      }
      if (scenario === "http_403") {
        res.writeHead(403, { "content-type": "text/plain" }).end("forbidden");
        return;
      }
      // Return tampered bytecode for code_mismatch.
      ok("0xdeadbeef");
      return;
    }
    if (body.method === "eth_call") {
      if (scenario === "contract_revert") {
        rpcErr(3, "execution reverted");
        return;
      }
      const callObj = body.params?.[0] as { data?: string } | undefined;
      if (callObj?.data?.toLowerCase() === paymentTokenCalldata.toLowerCase()) {
        ok(paymentTokenEncoded);
        return;
      }
      ok(versionEncoded);
      return;
    }
    if (body.method === "eth_getTransactionByHash") {
      ok(deployTx);
      return;
    }
    if (body.method === "eth_getTransactionReceipt") {
      ok(deployReceipt);
      return;
    }
    res.writeHead(404).end();
  });

  const retryOpts: V4RpcRetryOptions = {
    maxRetries: 2,
    attemptTimeoutMs: 250,
    initialBackoffMs: 15,
    maxBackoffMs: 40,
    maxTotalMs: 2_000,
  };

  try {
    // 1. Chain mismatch fails closed with zero retries.
    counts.clear();
    scenario = "chain_mismatch";
    await assert.rejects(
      () => PinnedV4Reader.open(rpc.url, "safe", 31337n, retryOpts),
      (err: unknown) => err instanceof V4RegistryError && err.code === "chain_mismatch",
    );
    assert.equal(counts.get("eth_chainId"), 1);

    // 2. EIP-1898 -32602 invalid params fails closed as rpc_unsupported with zero retries.
    counts.clear();
    scenario = "rpc_unsupported";
    const reader = await PinnedV4Reader.open(rpc.url, "safe", 31337n, retryOpts);
    await assert.rejects(
      () => reader.getCode(source.registry),
      (err: unknown) => err instanceof V4RegistryError && err.code === "rpc_unsupported",
    );
    assert.equal(counts.get("eth_getCode"), 1);

    // 3. Contract revert (JSON-RPC error on HTTP 200) fails closed with zero retries.
    counts.clear();
    scenario = "contract_revert";
    await assert.rejects(
      () => reader.read(source.registry, sharedRegistryV4Abi, "PROTOCOL_VERSION"),
      (err: unknown) => err instanceof V4RegistryError && err.code === "rpc_error",
    );
    assert.equal(counts.get("eth_call"), 1);

    // 4. Non-transient HTTP 403 fails closed with zero retries.
    counts.clear();
    scenario = "http_403";
    await assert.rejects(
      () => reader.getCode(source.registry),
      (err: unknown) => err instanceof V4RegistryError && err.code === "rpc_error",
    );
    assert.equal(counts.get("eth_getCode"), 1);

    // 5. Runtime bytecode verification mismatch (code_mismatch) fails closed with zero retries.
    counts.clear();
    scenario = "code_mismatch";
    await assert.rejects(
      () =>
        verifySharedSourceV4({
          source,
          expectedSourceSha256,
          rpcUrl: rpc.url,
          maxAgeSeconds: 300,
          now: () => BigInt(safeBlock.timestamp),
          rpcRetry: retryOpts,
        }),
      (err: unknown) => err instanceof V4RegistryError && err.code === "code_mismatch",
    );
    assert.equal(counts.get("eth_getCode"), 1);
  } finally {
    await rpc.close();
  }
});
