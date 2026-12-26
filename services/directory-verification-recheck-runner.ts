import {
  createPublicClient, createWalletClient, defineChain, http, keccak256,
  type Address, type Hex, type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { exact, insist, integer, object, text } from "../packages/community/common.ts";
import {
  createJsonFileRecheckStateStore, createViemHnsVerifierWritePort,
  createViemWeb2VerifierWritePort, DEFAULT_HNS_RECHECK_INTERVAL_SECONDS,
  DEFAULT_HNS_RENEW_BEFORE_EXPIRY_SECONDS, DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_WEB2_RECHECK_INTERVAL_SECONDS, DEFAULT_WEB2_RENEW_BEFORE_EXPIRY_SECONDS,
  MAX_HNS_VERIFICATION_AGE_SECONDS, MAX_WEB2_VERIFICATION_AGE_SECONDS,
  MemoryRecheckStateStore, runDirectoryVerificationRecheckTick,
  type CommunityRecheckTarget, type HnsControlProbeResult, type HnsProbeContext,
  type HnsVerifierWritePort, type RecheckStateStore, type RecheckTickReport,
  type Web2VerifierWritePort,
} from "../packages/community/directory-verification-recheck.ts";
import { address, chain, httpsOrigin } from "../packages/community/manifest-core.ts";
import { canonicalTld, sharedBytes32 } from "../packages/community/shared-identity.ts";
import {
  directoryV3Abi, directoryV3Build, parseWeb2ProfileDocument,
  type Web2DirectoryProfile,
} from "../packages/community/web2-directory.ts";
import { createHnsAttachmentRecheck, type HnsObservationSource } from "./directory-hns-observation.ts";

export { buildDirectoryRecheckConfig } from "../packages/community/directory-verification-recheck.ts";
export const DIRECTORY_RECHECK_CONFIG_SCHEMA = "pirate.directory-recheck-config/1";

export interface DirectoryRecheckCommunityConfig {
  readonly profile: Readonly<Web2DirectoryProfile>;
  readonly web2?: Readonly<{
    expectedOrigin: string;
    probeOrigin?: string;
    recheckIntervalSeconds: bigint;
    renewBeforeExpirySeconds: bigint;
    validitySeconds: bigint;
    probeTimeoutMs: number;
    allowAutoRevoke: boolean;
  }>;
  readonly hns?: Readonly<{
    tld: string;
    registry: Address;
    recheckIntervalSeconds: bigint;
    renewBeforeExpirySeconds: bigint;
    validitySeconds: bigint;
    allowAutoRevoke: boolean;
  }>;
}

export interface DirectoryRecheckConfig {
  readonly schema: typeof DIRECTORY_RECHECK_CONFIG_SCHEMA;
  readonly chainId: 6343 | 31337;
  readonly rpcUrl: string;
  readonly pollIntervalSeconds: number;
  readonly stateFilePath?: string;
  readonly verifiers: Readonly<{ web2SignerAddress?: Address; hnsSignerAddress?: Address }>;
  readonly communities: readonly DirectoryRecheckCommunityConfig[];
}

function parseSeconds(value: unknown, fallback: bigint, max: bigint, code: string): bigint {
  if (value === undefined) return fallback;
  const parsed = typeof value === "number" && Number.isSafeInteger(value)
    ? BigInt(value)
    : typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value) ? BigInt(value) : 0n;
  insist(parsed > 0n && parsed <= max, code);
  return parsed;
}

function parseEndpointUrl(
  value: unknown, chainId: 6343 | 31337, requireOriginOnly: boolean, invalidCode: string, insecureCode: string,
): string {
  const raw = text(value, 512);
  let url: URL;
  try { url = new URL(raw); } catch { insist(false, invalidCode); }
  insist(!url.username && !url.password && (!requireOriginOnly || url.origin === raw), invalidCode);
  if (url.protocol === "https:") return raw;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  insist(chainId === 31337 && url.protocol === "http:" && loopback, insecureCode);
  return raw;
}

export function parseDirectoryRecheckConfig(value: unknown): DirectoryRecheckConfig {
  const doc = object(value);
  exact(doc, [
    "schema", "chainId", "rpcUrl", "pollIntervalSeconds", "verifiers", "communities",
    ...(Object.hasOwn(doc, "stateFilePath") ? ["stateFilePath"] : []),
  ]);
  insist(doc.schema === DIRECTORY_RECHECK_CONFIG_SCHEMA, "wrong_recheck_config_schema");
  const chainId = chain(doc.chainId);
  const rpcUrl = parseEndpointUrl(doc.rpcUrl, chainId, false, "invalid_rpc_url", "insecure_rpc_url");
  const pollIntervalSeconds = integer(doc.pollIntervalSeconds, 1, 86_400);
  const stateFilePath = doc.stateFilePath === undefined ? undefined : text(doc.stateFilePath, 1024);

  const verifiersObj = object(doc.verifiers);
  exact(verifiersObj, [
    ...(Object.hasOwn(verifiersObj, "web2SignerAddress") ? ["web2SignerAddress"] : []),
    ...(Object.hasOwn(verifiersObj, "hnsSignerAddress") ? ["hnsSignerAddress"] : []),
  ]);
  const web2SignerAddress =
    verifiersObj.web2SignerAddress === undefined ? undefined : address(verifiersObj.web2SignerAddress);
  const hnsSignerAddress =
    verifiersObj.hnsSignerAddress === undefined ? undefined : address(verifiersObj.hnsSignerAddress);
  if (web2SignerAddress && hnsSignerAddress) {
    insist(web2SignerAddress !== hnsSignerAddress, "verifier_role_separation_required");
  }

  insist(Array.isArray(doc.communities) && doc.communities.length > 0, "recheck_communities_required");
  let anyWeb2 = false;
  let anyHns = false;
  const communities = doc.communities.map((item): DirectoryRecheckCommunityConfig => {
    const entry = object(item);
    exact(entry, [
      "profile",
      ...(Object.hasOwn(entry, "web2") ? ["web2"] : []),
      ...(Object.hasOwn(entry, "hns") ? ["hns"] : []),
    ]);
    const profile = parseWeb2ProfileDocument(entry.profile);
    insist(profile.chainId === chainId, "community_chain_id_mismatch");
    insist(entry.web2 !== undefined || entry.hns !== undefined, "community_track_required");

    let web2: DirectoryRecheckCommunityConfig["web2"];
    if (entry.web2 !== undefined) {
      anyWeb2 = true;
      const w = object(entry.web2);
      const validitySeconds = parseSeconds(
        w.validitySeconds, MAX_WEB2_VERIFICATION_AGE_SECONDS,
        MAX_WEB2_VERIFICATION_AGE_SECONDS, "invalid_web2_validity_seconds",
      );
      if (w.allowAutoRevoke !== undefined) insist(typeof w.allowAutoRevoke === "boolean", "invalid_web2_allow_auto_revoke");
      web2 = Object.freeze({
        expectedOrigin: httpsOrigin(w.expectedOrigin),
        probeOrigin: w.probeOrigin === undefined
          ? undefined
          : parseEndpointUrl(w.probeOrigin, chainId, true, "invalid_probe_origin", "insecure_probe_origin"),
        recheckIntervalSeconds: parseSeconds(
          w.recheckIntervalSeconds, DEFAULT_WEB2_RECHECK_INTERVAL_SECONDS,
          MAX_WEB2_VERIFICATION_AGE_SECONDS, "invalid_web2_recheck_interval",
        ),
        renewBeforeExpirySeconds: parseSeconds(
          w.renewBeforeExpirySeconds, DEFAULT_WEB2_RENEW_BEFORE_EXPIRY_SECONDS,
          validitySeconds - 1n, "invalid_web2_renewal_window",
        ),
        validitySeconds,
        probeTimeoutMs: w.probeTimeoutMs === undefined
          ? DEFAULT_PROBE_TIMEOUT_MS
          : integer(w.probeTimeoutMs, 250, 30_000),
        allowAutoRevoke: w.allowAutoRevoke === true,
      });
    }

    let hns: DirectoryRecheckCommunityConfig["hns"];
    if (entry.hns !== undefined) {
      anyHns = true;
      const h = object(entry.hns);
      const validitySeconds = parseSeconds(
        h.validitySeconds, MAX_HNS_VERIFICATION_AGE_SECONDS,
        MAX_HNS_VERIFICATION_AGE_SECONDS, "invalid_hns_validity_seconds",
      );
      if (h.allowAutoRevoke !== undefined) insist(typeof h.allowAutoRevoke === "boolean", "invalid_hns_allow_auto_revoke");
      hns = Object.freeze({
        tld: canonicalTld(h.tld),
        registry: address(h.registry),
        recheckIntervalSeconds: parseSeconds(
          h.recheckIntervalSeconds, DEFAULT_HNS_RECHECK_INTERVAL_SECONDS,
          MAX_HNS_VERIFICATION_AGE_SECONDS, "invalid_hns_recheck_interval",
        ),
        renewBeforeExpirySeconds: parseSeconds(
          h.renewBeforeExpirySeconds, DEFAULT_HNS_RENEW_BEFORE_EXPIRY_SECONDS,
          validitySeconds - 1n, "invalid_hns_renewal_window",
        ),
        validitySeconds,
        allowAutoRevoke: h.allowAutoRevoke === true,
      });
    }

    return Object.freeze({ profile, ...(web2 ? { web2 } : {}), ...(hns ? { hns } : {}) });
  });

  if (anyWeb2) insist(web2SignerAddress, "web2_signer_address_required");
  if (anyHns) insist(hnsSignerAddress, "hns_signer_address_required");

  return Object.freeze({
    schema: DIRECTORY_RECHECK_CONFIG_SCHEMA,
    chainId,
    rpcUrl,
    pollIntervalSeconds,
    ...(stateFilePath ? { stateFilePath } : {}),
    verifiers: Object.freeze({
      ...(web2SignerAddress ? { web2SignerAddress } : {}),
      ...(hnsSignerAddress ? { hnsSignerAddress } : {}),
    }),
    communities: Object.freeze(communities),
  });
}

const PUBLIC_FIXTURE_ADDRESSES: ReadonlySet<string> = new Set([
  "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
  "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc", "0x90f79bf6eb2c4f870365e785982e1f101e93b906",
  "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65", "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc",
  "0x976ea74026e726554db657fa54763abd0c3a0aa9", "0x14dc79964da2c08b23698b3d3cc7ca32193d9955",
  "0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f", "0xa0ee7a142d267c1f36714e4a8f75612f20a79720",
]);

export function assertVerifierSignerAllowed(hex: unknown, chainId: 6343 | 31337, rpcUrl: string): Hex {
  const normalized = sharedBytes32(hex);
  chain(chainId);
  let loopback = false;
  try { const { hostname } = new URL(rpcUrl); loopback = hostname === "127.0.0.1" || hostname === "localhost"; } catch {}
  if (chainId === 31337 && loopback) return normalized;
  insist(BigInt(normalized) > 1024n, "public_fixture_signer_refused", 403);
  insist(!/^0x([0-9a-f]{2})\1{31}$/i.test(normalized), "public_fixture_signer_refused", 403);
  const derived = privateKeyToAccount(normalized).address.toLowerCase();
  insist(!PUBLIC_FIXTURE_ADDRESSES.has(derived), "public_fixture_signer_refused", 403);
  return normalized;
}

export async function verifyConfiguredVerifierRoles(
  client: PublicClient,
  config: DirectoryRecheckConfig,
  writers?: Readonly<{ web2?: Web2VerifierWritePort; hns?: HnsVerifierWritePort }>,
): Promise<void> {
  insist((await client.getChainId()) === config.chainId, "wrong_application_chain", 503);
  const directories = new Map<Address, { web2: boolean; hns: boolean }>();
  for (const item of config.communities) {
    const row = directories.get(item.profile.directory) ?? { web2: false, hns: false };
    row.web2 ||= Boolean(item.web2);
    row.hns ||= Boolean(item.hns);
    directories.set(item.profile.directory, row);
  }
  // Read code and both verifier roles at one fresh height, even if the RPC
  // still serves an empty pre-deployment response for the symbolic head.
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  for (const [directory, tracks] of directories) {
    const code = await client.getCode({ address: directory, blockNumber });
    insist(code && keccak256(code) === directoryV3Build.runtimeCodeHash, "directory_runtime_code_mismatch", 503);
    if (tracks.web2) {
      insist(config.verifiers.web2SignerAddress, "web2_signer_address_required", 403);
      if (writers) {
        insist(writers.web2?.address?.toLowerCase() === config.verifiers.web2SignerAddress, "web2_writer_address_mismatch", 403);
      }
      const onChain = await client.readContract({ address: directory, blockNumber, abi: directoryV3Abi, functionName: "web2Verifier" });
      insist(onChain.toLowerCase() === config.verifiers.web2SignerAddress, "web2_verifier_role_mismatch", 403);
    }
    if (tracks.hns) {
      insist(config.verifiers.hnsSignerAddress, "hns_signer_address_required", 403);
      if (writers) {
        insist(writers.hns?.address?.toLowerCase() === config.verifiers.hnsSignerAddress, "hns_writer_address_mismatch", 403);
      }
      const onChain = await client.readContract({ address: directory, blockNumber, abi: directoryV3Abi, functionName: "namespaceVerifier" });
      insist(onChain.toLowerCase() === config.verifiers.hnsSignerAddress, "hns_verifier_role_mismatch", 403);
    }
  }
}

export interface DirectoryRecheckRunnerOptions {
  readonly config: DirectoryRecheckConfig;
  readonly client: PublicClient;
  readonly writers: Readonly<{ web2?: Web2VerifierWritePort; hns?: HnsVerifierWritePort }>;
  readonly stateStore?: RecheckStateStore;
  readonly observeHns?: (context: HnsProbeContext) => Promise<HnsControlProbeResult>;
  readonly hnsObservationSource?: HnsObservationSource;
  readonly fetchImpl?: typeof fetch;
  readonly onTick?: (report: RecheckTickReport) => void;
  readonly onError?: (error: unknown) => void;
}

export class DirectoryVerificationRecheckRunner {
  private readonly options: DirectoryRecheckRunnerOptions;
  private readonly stateStore: RecheckStateStore;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;

  constructor(options: DirectoryRecheckRunnerOptions) {
    this.options = options;
    this.stateStore = options.stateStore ??
      (options.config.stateFilePath ? createJsonFileRecheckStateStore(options.config.stateFilePath) : new MemoryRecheckStateStore());
  }

  async runOnce(input: { force?: boolean } = {}): Promise<RecheckTickReport> {
    await verifyConfiguredVerifierRoles(this.options.client, this.options.config, this.options.writers);
    const { client, config, observeHns, hnsObservationSource } = this.options;
    insist(!(observeHns && hnsObservationSource), "conflicting_hns_observers");
    const recheckAttachment = hnsObservationSource && config.verifiers.hnsSignerAddress
      ? createHnsAttachmentRecheck(client, config.verifiers.hnsSignerAddress, hnsObservationSource)
      : undefined;
    const targets: CommunityRecheckTarget[] = this.options.config.communities.map((item) => ({
      profile: item.profile,
      ...(item.web2 ? { web2: item.web2 } : {}),
      ...(item.hns ? {
        hns: {
          ...item.hns,
          recheckAttachment,
          observeHns: observeHns ??
            (async () => ({ kind: "unavailable" as const, reason: "hns_observer_unconfigured" })),
        },
      } : {}),
    }));
    const report = await runDirectoryVerificationRecheckTick({
      client: this.options.client, targets, writers: this.options.writers,
      stateStore: this.stateStore, fetchImpl: this.options.fetchImpl, force: input.force,
    });
    this.options.onTick?.(report);
    return report;
  }

  start(): void {
    if (this.timer) return;
    const execute = async () => {
      if (this.running) return;
      this.running = true;
      try { await this.runOnce(); } catch (error) { this.options.onError?.(error); } finally { this.running = false; }
    };
    void execute();
    this.timer = setInterval(execute, this.options.config.pollIntervalSeconds * 1000);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

export interface DirectoryRecheckWorkerEnv {
  readonly DIRECTORY_RECHECK_CONFIG_JSON?: string;
}

export interface DirectoryRecheckWorkerFactoryOptions<
  Env extends DirectoryRecheckWorkerEnv = DirectoryRecheckWorkerEnv,
> {
  readonly loadConfig?: (env: Env) => Promise<unknown> | unknown;
  readonly createRuntime: (
    config: DirectoryRecheckConfig,
    env: Env,
  ) => Promise<Omit<DirectoryRecheckRunnerOptions, "config">> | Omit<DirectoryRecheckRunnerOptions, "config">;
  readonly onTick?: (report: RecheckTickReport, controller: ScheduledController) => void;
}

export function createDirectoryRecheckWorker<
  Env extends DirectoryRecheckWorkerEnv = DirectoryRecheckWorkerEnv,
>(options: DirectoryRecheckWorkerFactoryOptions<Env>) {
  return {
    async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
      const work = (async () => {
        const rawConfig = options.loadConfig
          ? await options.loadConfig(env)
          : JSON.parse(text(env.DIRECTORY_RECHECK_CONFIG_JSON, 256 * 1024));
        const config = parseDirectoryRecheckConfig(rawConfig);
        const runtime = await options.createRuntime(config, env);
        const report = await new DirectoryVerificationRecheckRunner({ ...runtime, config }).runOnce();
        options.onTick?.(report, controller);
      })();
      ctx.waitUntil(work);
      await work;
    },
  };
}

function buildChain(chainId: 6343 | 31337, rpcUrl: string) {
  return defineChain({
    id: chainId, name: chainId === 6343 ? "MegaETH Testnet" : "Local Anvil",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

async function runCli(argv: readonly string[]): Promise<void> {
  const onceFlag = argv.includes("--once");
  const configIndex = argv.indexOf("--config");
  insist(configIndex >= 0 && typeof argv[configIndex + 1] === "string", "cli_config_path_required");
  const fs = await import("node:fs/promises");
  const config = parseDirectoryRecheckConfig(JSON.parse(await fs.readFile(argv[configIndex + 1]!, "utf8")));
  const network = buildChain(config.chainId, config.rpcUrl);
  const publicClient = createPublicClient({
    chain: network, transport: http(config.rpcUrl, { retryCount: 0, timeout: 15_000 }), cacheTime: 0,
  });
  const web2Hex = process.env.WEB2_VERIFIER_SIGNER_HEX;
  const hnsHex = process.env.HNS_VERIFIER_SIGNER_HEX;
  const makeWallet = (hex: string) => createWalletClient({
    chain: network, transport: http(config.rpcUrl),
    account: privateKeyToAccount(assertVerifierSignerAllowed(hex, config.chainId, config.rpcUrl)),
  });
  const runner = new DirectoryVerificationRecheckRunner({
    config, client: publicClient,
    writers: {
      web2: web2Hex ? createViemWeb2VerifierWritePort(publicClient, makeWallet(web2Hex)) : undefined,
      hns: hnsHex ? createViemHnsVerifierWritePort(publicClient, makeWallet(hnsHex)) : undefined,
    },
    onTick: (report) => { process.stdout.write(JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? String(v) : v)) + "\n"); },
    onError: (error) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); },
  });
  if (onceFlag) { await runner.runOnce(); return; }
  runner.start();
  const stop = () => { runner.stop(); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
