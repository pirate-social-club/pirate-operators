// Stateless V5 Handshake TLD checker service.
//
// Each checker process holds ONLY its own single checker key and reads ONLY its own
// pinned Handshake node and MegaETH/EVM RPC. Checkers never share keys, never talk to
// each other, and never write to any database or chain.
import { readFileSync, realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getAddress, hashTypedData, keccak256, recoverTypedDataAddress, stringToHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  evaluateHnsAttestationV5,
  type CheckerActionNameV5,
  type CheckerReplyPayloadV5,
} from "../packages/community-names/hns-binding.ts";
import {
  HnsObservationUnavailableError,
  HsdRpcClient,
  type HnsNameBindingObservation,
} from "../packages/community-names/hns-regtest-dns.ts";
import { attestationTypedDataV5, type AuthorityStateV4 } from "../packages/community-names/v4-claims.ts";
import {
  isCanonicalTldLabel,
  requireNonzeroAddress,
  sharedNamespaceIdFor,
  V4RegistryError,
} from "../packages/community-names/v4-codec.ts";
import {
  parseSharedRegistrySourceV4,
  sharedSourceSha256V4,
  verifySharedSourceV4,
  type SharedRegistrySourceV4,
  type SharedV4SourceOptions,
} from "../packages/community-names/v4-source.ts";
import { DEFAULT_MAX_SOURCE_AGE_SECONDS } from "./pirate-zone-sync-runner.ts";

const MAX_BODY_BYTES = 4096;
const NAMESPACE_UNKNOWN_SELECTOR = keccak256(stringToHex("NamespaceUnknown()")).slice(0, 10).toLowerCase();

export interface PirateTldCheckerConfig {
  host: string;
  port: number;
  rpcUrl: string;
  source: SharedRegistrySourceV4;
  expectedSourceSha256: string;
  maxSourceAgeSeconds: number;
  hsd: {
    nodeUrl: string;
    apiKey?: string;
    expectedNetwork: "main" | "regtest";
    requestTimeoutMs?: number;
  };
  checkerAddress: Address;
  checkerPrivateKey?: Hex;
  minRemainingHnsBlocks?: number;
}

export interface EvaluateAndSignCheckerOptions {
  action: CheckerActionNameV5;
  tld: string;
  controller?: Address;
  sourceOptions: SharedV4SourceOptions;
  checkerAddress: Address;
  signTypedData: (typedData: ReturnType<typeof attestationTypedDataV5>) => Promise<Hex>;
  observeNameBinding: (tld: string) => Promise<HnsNameBindingObservation>;
  nowSeconds?: () => bigint;
  minRemainingHnsBlocks?: number;
}

export type CheckerEvaluationHttpResult =
  | { readonly status: 200; readonly body: CheckerReplyPayloadV5 }
  | {
      readonly status: 400 | 409 | 503;
      readonly body: { error: string; message: string; retryable: boolean; details?: Record<string, unknown> };
    };

function isNamespaceUnknownError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let cur: unknown = error;
  while (cur !== null && cur !== undefined && !visited.has(cur)) {
    visited.add(cur);
    if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      for (const field of [rec.message, rec.details, rec.shortMessage, rec.data]) {
        if (typeof field === "string") {
          const lower = field.toLowerCase();
          if (lower.includes("namespaceunknown") || lower.includes(NAMESPACE_UNKNOWN_SELECTOR)) return true;
        }
      }
      cur = rec.cause;
    } else if (typeof cur === "string") {
      const lower = cur.toLowerCase();
      return lower.includes("namespaceunknown") || lower.includes(NAMESPACE_UNKNOWN_SELECTOR);
    } else {
      break;
    }
  }
  return false;
}

/** Run the full stateless checker pipeline:
 * 1. Tip-bracketed HNS observation from this checker's own node (fails closed on any ambiguity).
 * 2. Pinned safe-block V5 read checking live `isChecker(self)`, `checkerEpoch()`, and `authority(ns)`.
 * 3. Deterministic evaluation (`evaluateHnsAttestationV5`).
 * 4. Canonical `v.finish()` BEFORE signing!
 * 5. Sign EIP-712 `NamespaceAttestation` with this checker's sole key and self-verify recovery. */
export async function evaluateAndSignCheckerAttestation(
  options: EvaluateAndSignCheckerOptions,
): Promise<CheckerEvaluationHttpResult> {
  const tld = options.tld.trim().toLowerCase().replace(/\.$/, "");
  if (!isCanonicalTldLabel(tld)) {
    return {
      status: 400,
      body: { error: "invalid_tld", message: `invalid tld: ${options.tld}`, retryable: false },
    };
  }
  let expectedController: Address | undefined;
  if (options.controller !== undefined) {
    if (options.action !== "open" && options.action !== "rebind") {
      return {
        status: 400,
        body: { error: "invalid_request", message: `controller is only allowed for open or rebind`, retryable: false },
      };
    }
    try {
      expectedController = requireNonzeroAddress(options.controller, "invalid_address");
    } catch {
      return {
        status: 400,
        body: { error: "invalid_controller", message: "controller must be a non-zero EVM address", retryable: false },
      };
    }
  }

  let obs: HnsNameBindingObservation;
  try {
    obs = await options.observeNameBinding(tld);
  } catch (error) {
    if (error instanceof HnsObservationUnavailableError) {
      return {
        status: 503,
        body: { error: error.code, message: error.message, retryable: true },
      };
    }
    return {
      status: 503,
      body: {
        error: "hns_unavailable",
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      },
    };
  }

  let v: Awaited<ReturnType<typeof verifySharedSourceV4>>;
  try {
    v = await verifySharedSourceV4(options.sourceOptions);
  } catch (error) {
    const code = error instanceof V4RegistryError ? error.code : "evm_unavailable";
    return {
      status: 503,
      body: {
        error: code,
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      },
    };
  }

  const selfAddress = getAddress(options.checkerAddress);
  const namespaceId = sharedNamespaceIdFor(tld);
  let isActiveChecker: boolean;
  let checkerEpoch: bigint;
  let authority: AuthorityStateV4 | null = null;
  try {
    [isActiveChecker, checkerEpoch] = await Promise.all([
      v.reader.read(v.source.registry, v.abi, "isChecker", [selfAddress]) as Promise<boolean>,
      v.reader.read(v.source.registry, v.abi, "checkerEpoch", []) as Promise<bigint>,
    ]);
    try {
      const rawAuth = (await v.reader.read(v.source.registry, v.abi, "authority", [namespaceId])) as AuthorityStateV4;
      if (rawAuth.tld && rawAuth.tld.length > 0) authority = rawAuth;
    } catch (authErr) {
      if (!isNamespaceUnknownError(authErr)) throw authErr;
      authority = null;
    }
    // Finish the canonical safe-block check BEFORE evaluating/signing!
    await v.finish();
  } catch (error) {
    const code = error instanceof V4RegistryError ? error.code : "evm_unavailable";
    return {
      status: 503,
      body: {
        error: code,
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      },
    };
  }

  if (!isActiveChecker) {
    return {
      status: 503,
      body: {
        error: "checker_not_authorized",
        message: `checker ${selfAddress} is not an active checker on chain`,
        retryable: false,
      },
    };
  }

  const nowSec = (options.nowSeconds ?? (() => BigInt(Math.floor(Date.now() / 1000))))();
  const evaluation = evaluateHnsAttestationV5({
    action: options.action,
    tld,
    chainId: v.source.chainId,
    registry: v.source.registry,
    observation: obs,
    authority,
    checkerEpoch,
    safeEvmTimestamp: v.reader.block.timestamp,
    nowSeconds: nowSec,
    ...(expectedController ? { expectedController } : {}),
    ...(options.minRemainingHnsBlocks !== undefined ? { minRemainingHnsBlocks: options.minRemainingHnsBlocks } : {}),
  });

  if (!evaluation.ok) {
    return {
      status: evaluation.retryable ? 503 : 409,
      body: {
        error: evaluation.code,
        message: evaluation.message,
        retryable: evaluation.retryable,
        ...(evaluation.details ? { details: evaluation.details } : {}),
      },
    };
  }

  const typedData = attestationTypedDataV5(v.abi, v.preparationSource, evaluation.attestation);
  const digest = hashTypedData(typedData);
  const signature = await options.signTypedData(typedData);
  const recovered = getAddress(await recoverTypedDataAddress({ ...typedData, signature }));
  if (recovered !== selfAddress) {
    return {
      status: 503,
      body: {
        error: "checker_signer_mismatch",
        message: `signed attestation recovered ${recovered}, expected ${selfAddress}`,
        retryable: false,
      },
    };
  }

  return {
    status: 200,
    body: {
      schema: "pirate.v5-checker-attestation/1",
      checker: selfAddress,
      digest,
      attestation: {
        action: evaluation.attestation.action,
        namespaceId: evaluation.attestation.namespaceId,
        controller: evaluation.attestation.controller,
        authorizationHash: evaluation.attestation.authorizationHash,
        evidenceHash: evaluation.attestation.evidenceHash,
        observedAt: evaluation.attestation.observedAt.toString(),
        validUntil: evaluation.attestation.validUntil.toString(),
        submitBy: evaluation.attestation.submitBy.toString(),
        checkerEpoch: evaluation.attestation.checkerEpoch.toString(),
        expectedRevision: evaluation.attestation.expectedRevision.toString(),
      },
      signature,
      ...(evaluation.holderAddress ? { holderAddress: evaluation.holderAddress } : {}),
      ...(evaluation.lossReason ? { lossReason: evaluation.lossReason } : {}),
      confirmations: evaluation.confirmations,
    },
  };
}

export function parseCheckerConfig(raw: unknown): PirateTldCheckerConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid_config: checker config must be an object");
  }
  const obj = raw as Record<string, unknown>;
  const host = String(obj.host ?? "127.0.0.1").trim() || "127.0.0.1";
  const port = Number(obj.port ?? 0);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error("invalid_config: invalid port");
  }
  const source = parseSharedRegistrySourceV4(obj.source);
  const expectedSourceSha256 = sharedSourceSha256V4(source);
  const rpcUrl = String(obj.rpcUrl ?? "").trim();
  if (!rpcUrl) throw new Error("invalid_config: rpcUrl is required");
  const maxSourceAgeSeconds = Number(obj.maxSourceAgeSeconds ?? DEFAULT_MAX_SOURCE_AGE_SECONDS);
  if ((source.chainId === 6343 || source.chainId === 4326) && maxSourceAgeSeconds < DEFAULT_MAX_SOURCE_AGE_SECONDS) {
    throw new Error(`invalid_config: maxSourceAgeSeconds must be >= ${DEFAULT_MAX_SOURCE_AGE_SECONDS} on MegaETH`);
  }
  const hsdRaw = obj.hsd as Record<string, unknown> | undefined;
  if (
    !hsdRaw ||
    typeof hsdRaw.nodeUrl !== "string" ||
    (hsdRaw.expectedNetwork !== "main" && hsdRaw.expectedNetwork !== "regtest")
  ) {
    throw new Error("invalid_config: hsd { nodeUrl, expectedNetwork } is required");
  }
  const checkerPrivateKey =
    typeof obj.checkerPrivateKey === "string" && obj.checkerPrivateKey.trim().length > 0
      ? (obj.checkerPrivateKey.trim() as Hex)
      : undefined;
  const checkerAddress = checkerPrivateKey
    ? privateKeyToAccount(checkerPrivateKey).address
    : requireNonzeroAddress(obj.checkerAddress, "invalid_config");
  return {
    host,
    port,
    rpcUrl,
    source,
    expectedSourceSha256,
    maxSourceAgeSeconds,
    hsd: {
      nodeUrl: hsdRaw.nodeUrl,
      ...(typeof hsdRaw.apiKey === "string" ? { apiKey: hsdRaw.apiKey } : {}),
      expectedNetwork: hsdRaw.expectedNetwork,
      ...(typeof hsdRaw.requestTimeoutMs === "number" ? { requestTimeoutMs: hsdRaw.requestTimeoutMs } : {}),
    },
    checkerAddress,
    ...(checkerPrivateKey ? { checkerPrivateKey } : {}),
    ...(typeof obj.minRemainingHnsBlocks === "number" ? { minRemainingHnsBlocks: obj.minRemainingHnsBlocks } : {}),
  };
}

function readBoundedJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        rejectBody(new Error("payload_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          rejectBody(new Error("invalid_json"));
          return;
        }
        resolveBody(parsed as Record<string, unknown>);
      } catch {
        rejectBody(new Error("invalid_json"));
      }
    });
    req.on("error", rejectBody);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

export interface StartPirateTldCheckerOptions {
  config: PirateTldCheckerConfig;
  signTypedData?: (typedData: ReturnType<typeof attestationTypedDataV5>) => Promise<Hex>;
  observeNameBinding?: (tld: string) => Promise<HnsNameBindingObservation>;
  sourceOptions?: () => Promise<SharedV4SourceOptions>;
  nowSeconds?: () => bigint;
}

export async function startPirateTldCheckerServer(options: StartPirateTldCheckerOptions) {
  const { config } = options;
  const hsdClient = new HsdRpcClient({
    nodeUrl: config.hsd.nodeUrl,
    ...(config.hsd.apiKey ? { apiKey: config.hsd.apiKey } : {}),
    expectedNetwork: config.hsd.expectedNetwork,
    ...(config.hsd.requestTimeoutMs ? { requestTimeoutMs: config.hsd.requestTimeoutMs } : {}),
  });

  const signTypedData =
    options.signTypedData ??
    (config.checkerPrivateKey
      ? (typedData: ReturnType<typeof attestationTypedDataV5>) =>
          privateKeyToAccount(config.checkerPrivateKey!).signTypedData(typedData as never)
      : undefined);
  if (!signTypedData) {
    throw new Error("checker_signer_required: provide checkerPrivateKey or signTypedData callback");
  }
  const observeNameBinding = options.observeNameBinding ?? ((tld: string) => hsdClient.observeNameBinding(tld));
  const getSourceOptions =
    options.sourceOptions ??
    (async (): Promise<SharedV4SourceOptions> => ({
      source: config.source,
      expectedSourceSha256: config.expectedSourceSha256,
      rpcUrl: config.rpcUrl,
      maxAgeSeconds: config.maxSourceAgeSeconds,
      cacheVerifiedDeployment: true,
      ...(options.nowSeconds ? { now: options.nowSeconds } : {}),
    }));

  const server = createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host ?? `${config.host}:${config.port}`;
      const url = new URL(req.url ?? "/", `http://${hostHeader}`);
      if (url.pathname === "/healthz") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          sendJson(res, 405, { error: "method_not_allowed" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          schema: "pirate.v5-tld-checker-health/1",
          checkerAddress: config.checkerAddress,
          chainId: config.source.chainId,
          registry: config.source.registry,
          hnsNetwork: config.hsd.expectedNetwork,
        });
        return;
      }

      const match = /^\/v5\/attest\/(open|refresh|pause|rebind)$/.exec(url.pathname);
      if (!match) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return;
      }
      const action = match[1] as CheckerActionNameV5;
      let body: Record<string, unknown>;
      try {
        body = await readBoundedJsonBody(req, MAX_BODY_BYTES);
      } catch (err) {
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : "invalid_json",
          message: "expected JSON object with tld",
          retryable: false,
        });
        return;
      }
      const allowedKeys = action === "open" || action === "rebind" ? new Set(["tld", "controller"]) : new Set(["tld"]);
      const keys = Object.keys(body);
      if (!keys.includes("tld") || typeof body.tld !== "string" || keys.some((k) => !allowedKeys.has(k))) {
        sendJson(res, 400, {
          error: "invalid_request",
          message: `expected tld${allowedKeys.has("controller") ? " and optional controller" : ""}`,
          retryable: false,
        });
        return;
      }
      if (body.controller !== undefined && typeof body.controller !== "string") {
        sendJson(res, 400, {
          error: "invalid_controller",
          message: "controller must be a string",
          retryable: false,
        });
        return;
      }
      const result = await evaluateAndSignCheckerAttestation({
        action,
        tld: body.tld,
        ...(typeof body.controller === "string" ? { controller: body.controller as Address } : {}),
        sourceOptions: await getSourceOptions(),
        checkerAddress: config.checkerAddress,
        signTypedData,
        observeNameBinding,
        nowSeconds: options.nowSeconds,
        minRemainingHnsBlocks: config.minRemainingHnsBlocks,
      });
      sendJson(res, result.status, result.body);
    } catch (error) {
      sendJson(res, 500, {
        error: "internal_error",
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      });
    }
  });

  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(config.port, config.host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("checker_bind_failed");
  }

  return {
    server,
    host: addr.address,
    port: addr.port,
    url: `http://${addr.address}:${addr.port}`,
    checkerAddress: config.checkerAddress,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.closeAllConnections();
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

const isMain =
  typeof process.argv[1] === "string" &&
  process.argv[1].length > 0 &&
  realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  (async () => {
    const { values } = parseArgs({ options: { config: { type: "string" } } });
    const configPath = values.config ?? process.env.PIRATE_CHECKER_CONFIG_PATH;
    if (!configPath) {
      throw new Error("usage: node services/pirate-tld-checker.ts --config <path.json>");
    }
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const merged: Record<string, unknown> = {
      ...raw,
      ...(process.env.PIRATE_CHECKER_PRIVATE_KEY ? { checkerPrivateKey: process.env.PIRATE_CHECKER_PRIVATE_KEY } : {}),
    };
    if (merged.hsd && typeof merged.hsd === "object" && !Array.isArray(merged.hsd) && process.env.PIRATE_HSD_API_KEY) {
      merged.hsd = { ...(merged.hsd as Record<string, unknown>), apiKey: process.env.PIRATE_HSD_API_KEY };
    }
    const config = parseCheckerConfig(merged);
    const running = await startPirateTldCheckerServer({ config });
    process.stdout.write(
      `${JSON.stringify({ event: "tld_checker_started", url: running.url, checkerAddress: running.checkerAddress, chainId: config.source.chainId })}\n`,
    );
    const stop = () => {
      void running.close().then(() => process.exit(0), () => process.exit(1));
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  })().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
