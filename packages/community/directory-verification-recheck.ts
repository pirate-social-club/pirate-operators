import {
  keccak256,
  sha256,
  zeroHash,
  type Address,
  type ContractFunctionReturnType,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import {
  canonical,
  CommunityError,
  hashText,
  insist,
  integer,
  object,
  text,
} from "./common.ts";
import { readBoundedStream } from "./ipfs.ts";
import { address, chain, httpsOrigin } from "./manifest-core.ts";
import { canonicalTld, sharedBytes32, sharedNamespaceId } from "./shared-identity.ts";
import { web2EvidenceCommitment } from "./web2-address-evidence.ts";
import {
  directoryV3Abi,
  directoryV3Build,
  validateWeb2Profile,
  web2ProfileDocument,
  type Web2DirectoryProfile,
} from "./web2-directory.ts";

// Constants matching contracts/community/CommunityDirectoryV3.sol:14-15.
export const MAX_WEB2_VERIFICATION_AGE_SECONDS = 30n * 86_400n;
export const MAX_HNS_VERIFICATION_AGE_SECONDS = 86_400n;
export const DEFAULT_WEB2_RECHECK_INTERVAL_SECONDS = 86_400n;
export const DEFAULT_WEB2_RENEW_BEFORE_EXPIRY_SECONDS = 7n * 86_400n;
export const DEFAULT_HNS_RECHECK_INTERVAL_SECONDS = 3_600n;
export const DEFAULT_HNS_RENEW_BEFORE_EXPIRY_SECONDS = 21_600n;
export const MAX_WEB2_PROBE_BYTES = 64 * 1024;
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;

type CommunityRow = ContractFunctionReturnType<
  typeof directoryV3Abi,
  "view",
  "getCommunity"
>;
type OriginRow = ContractFunctionReturnType<
  typeof directoryV3Abi,
  "view",
  "getOrigin"
>;
type Web2LeaseRow = ContractFunctionReturnType<
  typeof directoryV3Abi,
  "view",
  "getWeb2Verification"
>;
type HnsLeaseRow = ContractFunctionReturnType<
  typeof directoryV3Abi,
  "view",
  "getHnsAttachment"
>;

export type RecheckTrack = "web2" | "hns";
export type RecheckAction =
  | "rechecked_ok"
  | "renewed"
  | "deferred_unavailable"
  | "deferred_config_mismatch"
  | "confirmed_loss_observed"
  | "revoked"
  | "already_unverified"
  | "skipped_not_due"
  | "skipped_unconfigured";

export interface ProofAuthorityState {
  readonly verifier: Address;
  readonly generation: bigint;
  readonly invalidatedAt: bigint;
}

export interface CommunityVerificationChainState {
  readonly profile: Readonly<Web2DirectoryProfile>;
  readonly safeBlockNumber: bigint;
  readonly safeBlockHash: Hex;
  readonly safeBlockTimestamp: bigint;
  readonly community: CommunityRow;
  readonly origin: OriginRow;
  readonly web2: Readonly<{
    revision: bigint;
    proof: Web2LeaseRow[1];
    verified: boolean;
    authority: ProofAuthorityState;
    acceptedGeneration: bigint;
  }>;
  readonly hns: Readonly<{
    revision: bigint;
    proof: HnsLeaseRow[1];
    verified: boolean;
    authority: ProofAuthorityState;
    acceptedGeneration: bigint;
  }>;
}

export type Web2ControlProbeResult =
  | Readonly<{
      kind: "verified";
      method: "https" | "dns-txt";
      challengeDigest: Hex;
      observationDigest: Hex;
      observedAt: bigint;
    }>
  | Readonly<{
      kind: "unavailable";
      reason: string;
    }>
  | Readonly<{
      kind: "confirmed_loss";
      reason: string;
      reasonSha256: Hex;
    }>;

export type HnsControlProbeResult =
  | Readonly<{
      kind: "verified";
      hnsHeight: bigint;
      hnsBlockHash: Hex;
      namespaceId: Hex;
      namespaceAuthorizationHash: Hex;
      namespaceAuthorizationRevision: bigint;
      observedAt: bigint;
      evidenceSha256: Hex;
    }>
  | Readonly<{
      kind: "unavailable";
      reason: string;
    }>
  | Readonly<{
      kind: "confirmed_loss";
      reason: string;
      reasonSha256: Hex;
    }>;

export interface Web2VerificationProof {
  readonly originRevision: bigint;
  readonly controllerRevision: bigint;
  readonly observedAt: bigint;
  readonly validUntil: bigint;
  readonly evidenceSha256: Hex;
}

export interface HnsAttachmentProof {
  readonly registry: Address;
  readonly namespaceId: Hex;
  readonly namespaceAuthorizationHash: Hex;
  readonly namespaceAuthorizationRevision: bigint;
  readonly controllerRevision: bigint;
  readonly hnsHeight: bigint;
  readonly hnsBlockHash: Hex;
  readonly observedAt: bigint;
  readonly validUntil: bigint;
  readonly evidenceSha256: Hex;
}

export interface Web2VerifierWritePort {
  readonly address?: Address;
  verifyWeb2(input: {
    profile: Readonly<Web2DirectoryProfile>;
    communityId: Hex;
    expectedRevision: bigint;
    proof: Web2VerificationProof;
  }): Promise<{ txHash: Hex }>;
  revokeWeb2(input: {
    profile: Readonly<Web2DirectoryProfile>;
    communityId: Hex;
    expectedRevision: bigint;
    reasonSha256: Hex;
  }): Promise<{ txHash: Hex }>;
}

export interface HnsVerifierWritePort {
  readonly address?: Address;
  attachHns(input: {
    profile: Readonly<Web2DirectoryProfile>;
    communityId: Hex;
    tld: string;
    expectedRevision: bigint;
    proof: HnsAttachmentProof;
  }): Promise<{ txHash: Hex }>;
  revokeHns(input: {
    profile: Readonly<Web2DirectoryProfile>;
    communityId: Hex;
    expectedRevision: bigint;
    reasonSha256: Hex;
  }): Promise<{ txHash: Hex }>;
}

export interface Web2ProbeContext {
  readonly profile: Readonly<Web2DirectoryProfile>;
  readonly expectedOrigin: string;
  readonly probeOrigin?: string;
  readonly safeBlockNumber: bigint;
  readonly safeBlockTimestamp: bigint;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
}

export interface HnsProbeContext {
  readonly profile: Readonly<Web2DirectoryProfile>;
  readonly tld: string;
  readonly registry: Address;
  readonly expectedNamespaceId: Hex;
  readonly safeBlockNumber: bigint;
  readonly safeBlockTimestamp: bigint;
}

export interface Web2TrackTarget {
  readonly expectedOrigin: string;
  readonly probeOrigin?: string;
  readonly recheckIntervalSeconds?: bigint;
  readonly renewBeforeExpirySeconds?: bigint;
  readonly validitySeconds?: bigint;
  readonly probeTimeoutMs?: number;
  readonly allowAutoRevoke?: boolean;
  readonly probe?: (context: Web2ProbeContext) => Promise<Web2ControlProbeResult>;
}

export interface HnsTrackTarget {
  readonly tld: string;
  readonly registry: Address;
  readonly recheckIntervalSeconds?: bigint;
  readonly renewBeforeExpirySeconds?: bigint;
  readonly validitySeconds?: bigint;
  readonly allowAutoRevoke?: boolean;
  readonly observeHns: (context: HnsProbeContext) => Promise<HnsControlProbeResult>;
  readonly recheckAttachment?: (
    context: HnsProbeContext, state: CommunityVerificationChainState,
  ) => Promise<Exclude<HnsControlProbeResult, { kind: "confirmed_loss" }>>;
}

export interface CommunityRecheckTarget {
  readonly profile: Web2DirectoryProfile;
  readonly web2?: Web2TrackTarget;
  readonly hns?: HnsTrackTarget;
}

export interface RecheckTrackState {
  readonly communityId: Hex;
  readonly track: RecheckTrack;
  readonly lastCheckedAt: bigint;
  readonly nextDueAt: bigint;
  readonly consecutiveUnavailable: number;
  readonly lastAction: RecheckAction;
  readonly lastTxHash?: Hex;
  readonly lastReason?: string;
}

export interface RecheckStateStore {
  get(communityId: Hex, track: RecheckTrack): Promise<RecheckTrackState | undefined>;
  set(state: RecheckTrackState): Promise<void>;
}

export interface TrackRecheckOutcome {
  readonly track: RecheckTrack;
  readonly status: "ok" | "error";
  readonly action?: RecheckAction;
  readonly txHash?: Hex;
  readonly observedAt?: bigint;
  readonly validUntil?: bigint;
  readonly revisionBefore?: bigint;
  readonly reason?: string;
  readonly error?: string;
}

export interface CommunityRecheckOutcome {
  readonly communityId: Hex;
  readonly safeBlockNumber?: bigint;
  readonly safeBlockTimestamp?: bigint;
  readonly web2: TrackRecheckOutcome;
  readonly hns: TrackRecheckOutcome;
  readonly error?: string;
}

export interface RecheckTickReport {
  readonly results: readonly CommunityRecheckOutcome[];
}

export interface RecheckTickOptions {
  readonly client: PublicClient;
  readonly targets: readonly CommunityRecheckTarget[];
  readonly writers: Readonly<{
    web2?: Web2VerifierWritePort;
    hns?: HnsVerifierWritePort;
  }>;
  readonly stateStore?: RecheckStateStore;
  readonly fetchImpl?: typeof fetch;
  readonly force?: boolean;
  readonly allowAutoRevoke?: boolean;
}

function stateKey(communityId: Hex, track: RecheckTrack): string {
  return `${communityId.toLowerCase()}:${track}`;
}

export class MemoryRecheckStateStore implements RecheckStateStore {
  private readonly records = new Map<string, RecheckTrackState>();

  async get(
    communityId: Hex,
    track: RecheckTrack,
  ): Promise<RecheckTrackState | undefined> {
    return this.records.get(stateKey(communityId, track));
  }

  async set(state: RecheckTrackState): Promise<void> {
    this.records.set(stateKey(state.communityId, state.track), Object.freeze({ ...state }));
  }

  entries(): readonly RecheckTrackState[] {
    return Object.freeze([...this.records.values()]);
  }
}

interface SerializedTrackState {
  communityId: Hex;
  track: RecheckTrack;
  lastCheckedAt: string;
  nextDueAt: string;
  consecutiveUnavailable: number;
  lastAction: RecheckAction;
  lastTxHash?: Hex;
  lastReason?: string;
}

export function serializeRecheckStates(states: readonly RecheckTrackState[]): string {
  const payload = {
    schema: "pirate.directory-recheck-state/1",
    entries: states.map((entry): SerializedTrackState => ({
      communityId: entry.communityId,
      track: entry.track,
      lastCheckedAt: String(entry.lastCheckedAt),
      nextDueAt: String(entry.nextDueAt),
      consecutiveUnavailable: entry.consecutiveUnavailable,
      lastAction: entry.lastAction,
      ...(entry.lastTxHash ? { lastTxHash: entry.lastTxHash } : {}),
      ...(entry.lastReason ? { lastReason: entry.lastReason } : {}),
    })),
  };
  return JSON.stringify(payload, null, 2);
}

const RECHECK_ACTIONS: ReadonlySet<string> = new Set<RecheckAction>([
  "rechecked_ok",
  "renewed",
  "deferred_unavailable",
  "deferred_config_mismatch",
  "confirmed_loss_observed",
  "revoked",
  "already_unverified",
  "skipped_not_due",
  "skipped_unconfigured",
]);

export function parseRecheckStates(raw: string): RecheckTrackState[] {
  const doc = object(JSON.parse(raw));
  insist(doc.schema === "pirate.directory-recheck-state/1", "invalid_recheck_state_schema");
  insist(Array.isArray(doc.entries), "invalid_recheck_state_entries");
  return doc.entries.map((item) => {
    const entry = object(item);
    const track = entry.track;
    insist(track === "web2" || track === "hns", "invalid_recheck_state_track");
    insist(
      typeof entry.lastCheckedAt === "string" && typeof entry.nextDueAt === "string",
      "invalid_recheck_state_timestamps",
    );
    insist(
      typeof entry.consecutiveUnavailable === "number" &&
        Number.isSafeInteger(entry.consecutiveUnavailable) &&
        entry.consecutiveUnavailable >= 0,
      "invalid_recheck_state_counter",
    );
    insist(
      typeof entry.lastAction === "string" && RECHECK_ACTIONS.has(entry.lastAction),
      "invalid_recheck_state_action",
    );
    return Object.freeze({
      communityId: sharedBytes32(entry.communityId),
      track,
      lastCheckedAt: BigInt(entry.lastCheckedAt),
      nextDueAt: BigInt(entry.nextDueAt),
      consecutiveUnavailable: entry.consecutiveUnavailable,
      lastAction: entry.lastAction as RecheckAction,
      ...(typeof entry.lastTxHash === "string"
        ? { lastTxHash: sharedBytes32(entry.lastTxHash) }
        : {}),
      ...(typeof entry.lastReason === "string" ? { lastReason: entry.lastReason } : {}),
    });
  });
}

export function createJsonFileRecheckStateStore(filePath: string): RecheckStateStore {
  const memory = new MemoryRecheckStateStore();
  let loadPromise: Promise<void> | undefined;
  let writeQueue: Promise<void> = Promise.resolve();

  function ensureLoaded(): Promise<void> {
    if (!loadPromise) {
      loadPromise = (async () => {
        const fs = await import("node:fs/promises");
        try {
          const content = await fs.readFile(filePath, "utf8");
          for (const entry of parseRecheckStates(content)) {
            await memory.set(entry);
          }
        } catch (error) {
          if ((error as { code?: string }).code !== "ENOENT") {
            loadPromise = undefined;
            throw error;
          }
        }
      })();
    }
    return loadPromise;
  }

  return {
    async get(communityId: Hex, track: RecheckTrack) {
      await ensureLoaded();
      return memory.get(communityId, track);
    },
    async set(state: RecheckTrackState) {
      const next = writeQueue.then(async () => {
        await ensureLoaded();
        await memory.set(state);
        const fs = await import("node:fs/promises");
        const path = await import("node:path");
        const dir = path.dirname(filePath);
        await fs.mkdir(dir, { recursive: true });
        const tempPath = path.join(
          dir,
          `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        );
        const payload = serializeRecheckStates(memory.entries());
        try {
          await fs.writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 });
          await fs.rename(tempPath, filePath);
        } catch (error) {
          await fs.unlink(tempPath).catch(() => {});
          throw error;
        }
      });
      writeQueue = next.catch(() => {});
      return next;
    },
  };
}

function validateProbeBaseOrigin(
  expectedOrigin: string,
  chainId: 6343 | 31337,
  probeOrigin?: string,
): string {
  const canonicalExpected = httpsOrigin(expectedOrigin);
  if (probeOrigin === undefined) return canonicalExpected;
  let parsed: URL;
  try {
    parsed = new URL(probeOrigin);
  } catch {
    throw new CommunityError("invalid_probe_origin");
  }
  insist(
    parsed.origin === probeOrigin && !parsed.username && !parsed.password,
    "invalid_probe_origin",
  );
  if (parsed.protocol === "https:") return probeOrigin;
  const loopbackHost =
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  insist(
    chainId === 31337 && parsed.protocol === "http:" && loopbackHost,
    "insecure_probe_origin_rejected",
  );
  return probeOrigin;
}

export async function probeWeb2OriginControl(
  context: Web2ProbeContext,
): Promise<Web2ControlProbeResult> {
  const profile = validateWeb2Profile(context.profile);
  const expectedOrigin = httpsOrigin(context.expectedOrigin);
  const baseOrigin = validateProbeBaseOrigin(
    expectedOrigin,
    profile.chainId,
    context.probeOrigin,
  );
  const probeUrl = `${baseOrigin}/.well-known/pirate-client.json`;
  let response: Response;
  try {
    response = await context.fetchImpl(probeUrl, {
      method: "GET",
      cache: "no-store",
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(context.timeoutMs),
    });
  } catch (error) {
    return Object.freeze({
      kind: "unavailable",
      reason: `network_error:${error instanceof Error ? error.message : String(error)}`,
    });
  }
  if (response.status >= 300 && response.status < 400) {
    return Object.freeze({
      kind: "unavailable",
      reason: `unexpected_redirect:${response.status}`,
    });
  }
  if (response.status !== 200) {
    return Object.freeze({
      kind: "unavailable",
      reason: `http_status:${response.status}`,
    });
  }
  if (!response.body) {
    return Object.freeze({
      kind: "unavailable",
      reason: "empty_probe_body",
    });
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedStream(response.body, MAX_WEB2_PROBE_BYTES);
  } catch (error) {
    return Object.freeze({
      kind: "unavailable",
      reason: `probe_body_error:${error instanceof Error ? error.message : String(error)}`,
    });
  }
  let parsed: Record<string, unknown>;
  try {
    const decoded = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    parsed = object(JSON.parse(decoded));
  } catch {
    return Object.freeze({
      kind: "unavailable",
      reason: "invalid_probe_json",
    });
  }
  if (parsed.schema !== "pirate.community-client-config/1") {
    return Object.freeze({
      kind: "unavailable",
      reason: "unexpected_client_config_schema",
    });
  }
  if (
    typeof parsed.communityId !== "string" ||
    typeof parsed.canonicalOrigin !== "string"
  ) {
    return Object.freeze({
      kind: "unavailable",
      reason: "missing_client_config_identity",
    });
  }
  if (parsed.communityId.toLowerCase() !== profile.communityId.toLowerCase()) {
    const reason = "confirmed_loss:community_id_mismatch";
    return Object.freeze({
      kind: "confirmed_loss",
      reason,
      reasonSha256: hashText(
        canonical({
          reason,
          expectedCommunityId: profile.communityId,
          observedCommunityId: parsed.communityId,
          expectedOrigin,
        }),
      ),
    });
  }
  if (parsed.canonicalOrigin !== expectedOrigin) {
    const reason = "confirmed_loss:canonical_origin_mismatch";
    return Object.freeze({
      kind: "confirmed_loss",
      reason,
      reasonSha256: hashText(
        canonical({
          reason,
          communityId: profile.communityId,
          expectedOrigin,
          observedOrigin: parsed.canonicalOrigin,
        }),
      ),
    });
  }
  const challengeDigest = hashText(
    canonical({
      schema: "pirate.web2-recheck-challenge/1",
      chainId: profile.chainId,
      directory: profile.directory,
      communityId: profile.communityId,
      expectedOrigin,
      safeBlockNumber: String(context.safeBlockNumber),
      safeBlockTimestamp: String(context.safeBlockTimestamp),
    }),
  );
  const observationDigest = hashText(
    canonical({
      schema: "pirate.web2-recheck-observation/1",
      status: response.status,
      expectedOrigin,
      bodySha256: sha256(bytes),
    }),
  );
  return Object.freeze({
    kind: "verified",
    method: "https",
    challengeDigest,
    observationDigest,
    observedAt: context.safeBlockTimestamp,
  });
}

export async function readCommunityVerificationState(
  client: PublicClient,
  profile: Web2DirectoryProfile,
): Promise<CommunityVerificationChainState> {
  const validated = validateWeb2Profile(profile);
  insist(
    (await client.getChainId()) === validated.chainId,
    "wrong_application_chain",
    503,
  );
  const safe = await client.getBlock({ blockTag: "safe" });
  insist(
    typeof safe.number === "bigint" &&
      safe.number >= validated.deploymentBlock &&
      typeof safe.timestamp === "bigint" &&
      safe.timestamp >= 0n,
    "directory_safe_block_unavailable",
    503,
  );
  const safeBlockNumber = safe.number;
  const safeBlockHash = sharedBytes32(safe.hash);
  const safeBlockTimestamp = safe.timestamp;
  const communityRequest = {
    address: validated.directory,
    abi: directoryV3Abi,
    args: [validated.communityId],
    blockNumber: safeBlockNumber,
  } as const;
  const authorityRequest = {
    address: validated.directory,
    abi: directoryV3Abi,
    blockNumber: safeBlockNumber,
  } as const;
  const [
    code,
    community,
    origin,
    web2Lease,
    web2Verified,
    web2AuthorityRow,
    web2AcceptedGeneration,
    hnsLease,
    hnsVerified,
    hnsAuthorityRow,
    hnsAcceptedGeneration,
  ] = await Promise.all([
    client.getCode({ address: validated.directory, blockNumber: safeBlockNumber }),
    client.readContract({ ...communityRequest, functionName: "getCommunity" }),
    client.readContract({ ...communityRequest, functionName: "getOrigin" }),
    client.readContract({ ...communityRequest, functionName: "getWeb2Verification" }),
    client.readContract({ ...communityRequest, functionName: "isWeb2Verified" }),
    client.readContract({ ...authorityRequest, functionName: "getWeb2ProofAuthority" }),
    client.readContract({ ...communityRequest, functionName: "getWeb2ProofGeneration" }),
    client.readContract({ ...communityRequest, functionName: "getHnsAttachment" }),
    client.readContract({ ...communityRequest, functionName: "isHnsVerified" }),
    client.readContract({ ...authorityRequest, functionName: "getHnsProofAuthority" }),
    client.readContract({ ...communityRequest, functionName: "getHnsProofGeneration" }),
  ]);
  insist(
    code &&
      keccak256(code) === directoryV3Build.runtimeCodeHash &&
      keccak256(code) === validated.directoryCodeHash,
    "directory_runtime_code_mismatch",
    503,
  );
  return Object.freeze({
    profile: validated,
    safeBlockNumber,
    safeBlockHash,
    safeBlockTimestamp,
    community,
    origin,
    web2: Object.freeze({
      revision: web2Lease[0],
      proof: Object.freeze({ ...web2Lease[1] }),
      verified: web2Verified,
      authority: Object.freeze({
        verifier: web2AuthorityRow[0],
        generation: web2AuthorityRow[1],
        invalidatedAt: web2AuthorityRow[2],
      }),
      acceptedGeneration: web2AcceptedGeneration,
    }),
    hns: Object.freeze({
      revision: hnsLease[0],
      proof: Object.freeze({ ...hnsLease[1] }),
      verified: hnsVerified,
      authority: Object.freeze({
        verifier: hnsAuthorityRow[0],
        generation: hnsAuthorityRow[1],
        invalidatedAt: hnsAuthorityRow[2],
      }),
      acceptedGeneration: hnsAcceptedGeneration,
    }),
  });
}

function clampAndCheckObservedAt(
  rawObservedAt: bigint,
  safeBlockTimestamp: bigint,
  revision: bigint,
  priorObservedAt: bigint,
  authority: ProofAuthorityState,
  validitySeconds: bigint,
  maxAgeSeconds: bigint,
): { ok: true; observedAt: bigint; validUntil: bigint } | { ok: false; reason: string } {
  if (validitySeconds <= 0n || validitySeconds > maxAgeSeconds) {
    return { ok: false, reason: "invalid_validity_duration" };
  }
  const observedAt =
    rawObservedAt > safeBlockTimestamp ? safeBlockTimestamp : rawObservedAt;
  if (revision > 0n && observedAt <= priorObservedAt) {
    return { ok: false, reason: "observation_not_newer_than_prior" };
  }
  if (authority.generation > 1n && observedAt <= authority.invalidatedAt) {
    return { ok: false, reason: "observation_not_newer_than_invalidation" };
  }
  const validUntil = observedAt + validitySeconds;
  if (validUntil <= safeBlockTimestamp || validUntil - observedAt > maxAgeSeconds) {
    return { ok: false, reason: "computed_valid_until_expired" };
  }
  return { ok: true, observedAt, validUntil };
}

async function runWeb2Track(
  chainState: CommunityVerificationChainState,
  trackConfig: Web2TrackTarget,
  writer: Web2VerifierWritePort | undefined,
  stateStore: RecheckStateStore,
  fetchImpl: typeof fetch,
  force: boolean,
  tickAllowAutoRevoke: boolean,
): Promise<TrackRecheckOutcome> {
  const profile = chainState.profile;
  const expectedOrigin = httpsOrigin(trackConfig.expectedOrigin);
  const allowAutoRevoke = (trackConfig.allowAutoRevoke ?? tickAllowAutoRevoke) === true;
  const recheckInterval =
    trackConfig.recheckIntervalSeconds ?? DEFAULT_WEB2_RECHECK_INTERVAL_SECONDS;
  const renewBeforeExpiry =
    trackConfig.renewBeforeExpirySeconds ?? DEFAULT_WEB2_RENEW_BEFORE_EXPIRY_SECONDS;
  const validitySeconds =
    trackConfig.validitySeconds ?? MAX_WEB2_VERIFICATION_AGE_SECONDS;
  insist(recheckInterval > 0n, "invalid_web2_recheck_interval");
  insist(
    validitySeconds > 0n && validitySeconds <= MAX_WEB2_VERIFICATION_AGE_SECONDS,
    "invalid_web2_validity_seconds",
  );
  insist(
    renewBeforeExpiry > 0n && renewBeforeExpiry < validitySeconds,
    "invalid_web2_renewal_window",
  );

  const now = chainState.safeBlockTimestamp;
  const previousState = await stateStore.get(profile.communityId, "web2");
  const record = async (
    action: RecheckAction,
    txHash?: Hex,
    reason?: string,
  ): Promise<void> => {
    await stateStore.set({
      communityId: profile.communityId,
      track: "web2",
      lastCheckedAt: now,
      nextDueAt: now + recheckInterval,
      consecutiveUnavailable:
        action === "deferred_unavailable"
          ? (previousState?.consecutiveUnavailable ?? 0) + 1
          : 0,
      lastAction: action,
      ...(txHash ? { lastTxHash: txHash } : {}),
      ...(reason ? { lastReason: reason } : {}),
    });
  };

  if (hashText(expectedOrigin).toLowerCase() !== chainState.origin.sha256Digest.toLowerCase()) {
    await record("deferred_config_mismatch", undefined, "config_origin_hash_mismatch");
    return Object.freeze({
      track: "web2",
      status: "ok",
      action: "deferred_config_mismatch",
      revisionBefore: chainState.web2.revision,
      reason: "config_origin_hash_mismatch",
    });
  }

  const staleGeneration =
    chainState.web2.acceptedGeneration !== chainState.web2.authority.generation;
  const remaining =
    chainState.web2.verified && chainState.web2.proof.validUntil > now
      ? chainState.web2.proof.validUntil - now
      : 0n;
  const needsRenewal =
    !chainState.web2.verified || staleGeneration || remaining <= renewBeforeExpiry;

  if (!force && previousState && now < previousState.nextDueAt && !needsRenewal) {
    return Object.freeze({
      track: "web2",
      status: "ok",
      action: "skipped_not_due",
      revisionBefore: chainState.web2.revision,
    });
  }

  const probeFn = trackConfig.probe ?? probeWeb2OriginControl;
  const probe = await probeFn({
    profile,
    expectedOrigin,
    probeOrigin: trackConfig.probeOrigin,
    safeBlockNumber: chainState.safeBlockNumber,
    safeBlockTimestamp: now,
    timeoutMs: trackConfig.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    fetchImpl,
  });

  if (probe.kind === "unavailable") {
    await record("deferred_unavailable", undefined, probe.reason);
    return Object.freeze({
      track: "web2",
      status: "ok",
      action: "deferred_unavailable",
      revisionBefore: chainState.web2.revision,
      reason: probe.reason,
    });
  }

  if (probe.kind === "confirmed_loss") {
    if (!chainState.web2.verified) {
      await record("already_unverified", undefined, probe.reason);
      return Object.freeze({
        track: "web2",
        status: "ok",
        action: "already_unverified",
        revisionBefore: chainState.web2.revision,
        reason: probe.reason,
      });
    }
    if (!allowAutoRevoke) {
      await record("confirmed_loss_observed", undefined, probe.reason);
      return Object.freeze({
        track: "web2",
        status: "ok",
        action: "confirmed_loss_observed",
        revisionBefore: chainState.web2.revision,
        reason: probe.reason,
      });
    }
    insist(writer, "web2_verifier_writer_required", 500);
    const { txHash } = await writer.revokeWeb2({
      profile,
      communityId: profile.communityId,
      expectedRevision: chainState.web2.revision,
      reasonSha256: sharedBytes32(probe.reasonSha256),
    });
    await record("revoked", txHash, probe.reason);
    return Object.freeze({
      track: "web2",
      status: "ok",
      action: "revoked",
      txHash,
      revisionBefore: chainState.web2.revision,
      reason: probe.reason,
    });
  }

  if (!needsRenewal) {
    await record("rechecked_ok");
    return Object.freeze({
      track: "web2",
      status: "ok",
      action: "rechecked_ok",
      observedAt: probe.observedAt,
      validUntil: chainState.web2.proof.validUntil,
      revisionBefore: chainState.web2.revision,
    });
  }

  insist(writer, "web2_verifier_writer_required", 500);
  const timing = clampAndCheckObservedAt(
    probe.observedAt,
    now,
    chainState.web2.revision,
    chainState.web2.proof.observedAt,
    chainState.web2.authority,
    validitySeconds,
    MAX_WEB2_VERIFICATION_AGE_SECONDS,
  );
  if (!timing.ok) {
    await record("deferred_unavailable", undefined, timing.reason);
    return Object.freeze({
      track: "web2",
      status: "ok",
      action: "deferred_unavailable",
      revisionBefore: chainState.web2.revision,
      reason: timing.reason,
    });
  }

  const commitment = web2EvidenceCommitment(profile, {
    schema: "pirate.web2-address-evidence/1",
    chainId: profile.chainId,
    directory: profile.directory,
    communityId: profile.communityId,
    installationId: profile.installationId,
    controller: address(chainState.community.configuration.controller.toLowerCase()),
    controllerRevision: String(chainState.origin.controllerRevision),
    origin: expectedOrigin,
    originRevision: String(chainState.origin.revision),
    method: probe.method,
    challengeDigest: sharedBytes32(probe.challengeDigest),
    observationDigest: sharedBytes32(probe.observationDigest),
    observedAt: String(timing.observedAt),
  });
  const proof: Web2VerificationProof = Object.freeze({
    originRevision: chainState.origin.revision,
    controllerRevision: chainState.origin.controllerRevision,
    observedAt: timing.observedAt,
    validUntil: timing.validUntil,
    evidenceSha256: commitment.sha256,
  });
  const { txHash } = await writer.verifyWeb2({
    profile,
    communityId: profile.communityId,
    expectedRevision: chainState.web2.revision,
    proof,
  });
  await record("renewed", txHash);
  return Object.freeze({
    track: "web2",
    status: "ok",
    action: "renewed",
    txHash,
    observedAt: timing.observedAt,
    validUntil: timing.validUntil,
    revisionBefore: chainState.web2.revision,
  });
}

async function runHnsTrack(
  chainState: CommunityVerificationChainState,
  trackConfig: HnsTrackTarget,
  writer: HnsVerifierWritePort | undefined,
  stateStore: RecheckStateStore,
  force: boolean,
  tickAllowAutoRevoke: boolean,
): Promise<TrackRecheckOutcome> {
  const profile = chainState.profile;
  const tld = canonicalTld(trackConfig.tld);
  const registry = address(trackConfig.registry.toLowerCase());
  const allowAutoRevoke = (trackConfig.allowAutoRevoke ?? tickAllowAutoRevoke) === true;
  const expectedNamespaceId = sharedNamespaceId(tld);
  const recheckInterval =
    trackConfig.recheckIntervalSeconds ?? DEFAULT_HNS_RECHECK_INTERVAL_SECONDS;
  const renewBeforeExpiry =
    trackConfig.renewBeforeExpirySeconds ?? DEFAULT_HNS_RENEW_BEFORE_EXPIRY_SECONDS;
  const validitySeconds =
    trackConfig.validitySeconds ?? MAX_HNS_VERIFICATION_AGE_SECONDS;
  insist(recheckInterval > 0n, "invalid_hns_recheck_interval");
  insist(
    validitySeconds > 0n && validitySeconds <= MAX_HNS_VERIFICATION_AGE_SECONDS,
    "invalid_hns_validity_seconds",
  );
  insist(
    renewBeforeExpiry > 0n && renewBeforeExpiry < validitySeconds,
    "invalid_hns_renewal_window",
  );

  const now = chainState.safeBlockTimestamp;
  const previousState = await stateStore.get(profile.communityId, "hns");
  const staleGeneration =
    chainState.hns.acceptedGeneration !== chainState.hns.authority.generation;
  const remaining =
    chainState.hns.verified && chainState.hns.proof.validUntil > now
      ? chainState.hns.proof.validUntil - now
      : 0n;
  const needsRenewal =
    !chainState.hns.verified || staleGeneration || remaining <= renewBeforeExpiry;

  if (!force && previousState && now < previousState.nextDueAt && !needsRenewal) {
    return Object.freeze({
      track: "hns",
      status: "ok",
      action: "skipped_not_due",
      revisionBefore: chainState.hns.revision,
    });
  }

  const context: HnsProbeContext = {
    profile,
    tld,
    registry,
    expectedNamespaceId,
    safeBlockNumber: chainState.safeBlockNumber,
    safeBlockTimestamp: now,
  };
  // A corroborating read can only check a current lease. Never fall back to
  // another observer when this source is missing evidence or renewal is due.
  const probe: HnsControlProbeResult = !trackConfig.recheckAttachment
    ? await trackConfig.observeHns(context)
    : needsRenewal
      ? { kind: "unavailable", reason: "hns_current_attachment_required" }
      : await trackConfig.recheckAttachment(context, chainState);

  const record = async (
    action: RecheckAction,
    txHash?: Hex,
    reason?: string,
  ): Promise<void> => {
    await stateStore.set({
      communityId: profile.communityId,
      track: "hns",
      lastCheckedAt: now,
      nextDueAt: now + recheckInterval,
      consecutiveUnavailable:
        action === "deferred_unavailable"
          ? (previousState?.consecutiveUnavailable ?? 0) + 1
          : 0,
      lastAction: action,
      ...(txHash ? { lastTxHash: txHash } : {}),
      ...(reason ? { lastReason: reason } : {}),
    });
  };

  if (probe.kind === "unavailable") {
    await record("deferred_unavailable", undefined, probe.reason);
    return Object.freeze({
      track: "hns",
      status: "ok",
      action: "deferred_unavailable",
      revisionBefore: chainState.hns.revision,
      reason: probe.reason,
    });
  }

  if (probe.kind === "confirmed_loss") {
    if (!chainState.hns.verified) {
      await record("already_unverified", undefined, probe.reason);
      return Object.freeze({
        track: "hns",
        status: "ok",
        action: "already_unverified",
        revisionBefore: chainState.hns.revision,
        reason: probe.reason,
      });
    }
    if (!allowAutoRevoke) {
      await record("confirmed_loss_observed", undefined, probe.reason);
      return Object.freeze({
        track: "hns",
        status: "ok",
        action: "confirmed_loss_observed",
        revisionBefore: chainState.hns.revision,
        reason: probe.reason,
      });
    }
    insist(writer, "hns_verifier_writer_required", 500);
    const { txHash } = await writer.revokeHns({
      profile,
      communityId: profile.communityId,
      expectedRevision: chainState.hns.revision,
      reasonSha256: sharedBytes32(probe.reasonSha256),
    });
    await record("revoked", txHash, probe.reason);
    return Object.freeze({
      track: "hns",
      status: "ok",
      action: "revoked",
      txHash,
      revisionBefore: chainState.hns.revision,
      reason: probe.reason,
    });
  }

  if (!needsRenewal) {
    await record("rechecked_ok");
    return Object.freeze({
      track: "hns",
      status: "ok",
      action: "rechecked_ok",
      observedAt: probe.observedAt,
      validUntil: chainState.hns.proof.validUntil,
      revisionBefore: chainState.hns.revision,
    });
  }

  insist(writer, "hns_verifier_writer_required", 500);
  insist(probe.namespaceId === expectedNamespaceId, "hns_namespace_id_mismatch");
  const timing = clampAndCheckObservedAt(
    probe.observedAt,
    now,
    chainState.hns.revision,
    chainState.hns.proof.observedAt,
    chainState.hns.authority,
    validitySeconds,
    MAX_HNS_VERIFICATION_AGE_SECONDS,
  );
  if (!timing.ok) {
    await record("deferred_unavailable", undefined, timing.reason);
    return Object.freeze({
      track: "hns",
      status: "ok",
      action: "deferred_unavailable",
      revisionBefore: chainState.hns.revision,
      reason: timing.reason,
    });
  }

  const proof: HnsAttachmentProof = Object.freeze({
    registry,
    namespaceId: sharedBytes32(probe.namespaceId),
    namespaceAuthorizationHash: sharedBytes32(probe.namespaceAuthorizationHash),
    namespaceAuthorizationRevision: probe.namespaceAuthorizationRevision,
    controllerRevision: chainState.origin.controllerRevision,
    hnsHeight: probe.hnsHeight,
    hnsBlockHash: sharedBytes32(probe.hnsBlockHash),
    observedAt: timing.observedAt,
    validUntil: timing.validUntil,
    evidenceSha256: sharedBytes32(probe.evidenceSha256),
  });
  const { txHash } = await writer.attachHns({
    profile,
    communityId: profile.communityId,
    tld,
    expectedRevision: chainState.hns.revision,
    proof,
  });
  await record("renewed", txHash);
  return Object.freeze({
    track: "hns",
    status: "ok",
    action: "renewed",
    txHash,
    observedAt: timing.observedAt,
    validUntil: timing.validUntil,
    revisionBefore: chainState.hns.revision,
  });
}

function settledTrackOutcome(
  track: RecheckTrack,
  settled: PromiseSettledResult<TrackRecheckOutcome>,
): TrackRecheckOutcome {
  if (settled.status === "fulfilled") return settled.value;
  const reason = settled.reason;
  return Object.freeze({
    track,
    status: "error",
    error: reason instanceof Error ? reason.message : String(reason),
  });
}

export async function runDirectoryVerificationRecheckTick(
  options: RecheckTickOptions,
): Promise<RecheckTickReport> {
  const store = options.stateStore ?? new MemoryRecheckStateStore();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const force = options.force ?? false;
  const allowAutoRevoke = options.allowAutoRevoke === true;
  const results: CommunityRecheckOutcome[] = [];

  for (const target of options.targets) {
    let profile: Readonly<Web2DirectoryProfile>;
    try {
      profile = validateWeb2Profile(target.profile);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push(
        Object.freeze({
          communityId: target.profile.communityId,
          web2: Object.freeze({ track: "web2", status: "error", error: message }),
          hns: Object.freeze({ track: "hns", status: "error", error: message }),
          error: message,
        }),
      );
      continue;
    }

    let chainState: CommunityVerificationChainState;
    try {
      chainState = await readCommunityVerificationState(options.client, profile);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push(
        Object.freeze({
          communityId: profile.communityId,
          web2: Object.freeze({ track: "web2", status: "error", error: message }),
          hns: Object.freeze({ track: "hns", status: "error", error: message }),
          error: message,
        }),
      );
      continue;
    }

    const web2Promise: Promise<TrackRecheckOutcome> = target.web2
      ? runWeb2Track(
          chainState,
          target.web2,
          options.writers.web2,
          store,
          fetchImpl,
          force,
          allowAutoRevoke,
        )
      : Promise.resolve(
          Object.freeze({
            track: "web2",
            status: "ok",
            action: "skipped_unconfigured",
          }),
        );
    const hnsPromise: Promise<TrackRecheckOutcome> = target.hns
      ? runHnsTrack(
          chainState,
          target.hns,
          options.writers.hns,
          store,
          force,
          allowAutoRevoke,
        )
      : Promise.resolve(
          Object.freeze({
            track: "hns",
            status: "ok",
            action: "skipped_unconfigured",
          }),
        );

    const [web2Settled, hnsSettled] = await Promise.allSettled([
      web2Promise,
      hnsPromise,
    ]);
    results.push(
      Object.freeze({
        communityId: profile.communityId,
        safeBlockNumber: chainState.safeBlockNumber,
        safeBlockTimestamp: chainState.safeBlockTimestamp,
        web2: settledTrackOutcome("web2", web2Settled),
        hns: settledTrackOutcome("hns", hnsSettled),
      }),
    );
  }

  return Object.freeze({ results: Object.freeze(results) });
}

export function createViemWeb2VerifierWritePort(
  publicClient: PublicClient,
  walletClient: WalletClient,
): Web2VerifierWritePort {
  const account = walletClient.account;
  insist(account, "web2_wallet_account_required", 500);
  return {
    address: account.address.toLowerCase() as Address,
    async verifyWeb2({ profile, communityId, expectedRevision, proof }) {
      const txHash = await walletClient.writeContract({
        address: profile.directory,
        abi: directoryV3Abi,
        functionName: "verifyWeb2",
        args: [communityId, expectedRevision, proof],
        account,
        chain: walletClient.chain,
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
      insist(receipt.status === "success", "verify_web2_tx_reverted", 503);
      return { txHash };
    },
    async revokeWeb2({ profile, communityId, expectedRevision, reasonSha256 }) {
      const txHash = await walletClient.writeContract({
        address: profile.directory,
        abi: directoryV3Abi,
        functionName: "revokeWeb2",
        args: [communityId, expectedRevision, reasonSha256],
        account,
        chain: walletClient.chain,
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
      insist(receipt.status === "success", "revoke_web2_tx_reverted", 503);
      return { txHash };
    },
  };
}

export function createViemHnsVerifierWritePort(
  publicClient: PublicClient,
  walletClient: WalletClient,
): HnsVerifierWritePort {
  const account = walletClient.account;
  insist(account, "hns_wallet_account_required", 500);
  return {
    address: account.address.toLowerCase() as Address,
    async attachHns({ profile, communityId, tld, expectedRevision, proof }) {
      const txHash = await walletClient.writeContract({
        address: profile.directory,
        abi: directoryV3Abi,
        functionName: "attachHns",
        args: [communityId, tld, expectedRevision, proof],
        account,
        chain: walletClient.chain,
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
      insist(receipt.status === "success", "attach_hns_tx_reverted", 503);
      return { txHash };
    },
    async revokeHns({ profile, communityId, expectedRevision, reasonSha256 }) {
      const txHash = await walletClient.writeContract({
        address: profile.directory,
        abi: directoryV3Abi,
        functionName: "revokeHns",
        args: [communityId, expectedRevision, reasonSha256],
        account,
        chain: walletClient.chain,
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
      insist(receipt.status === "success", "revoke_hns_tx_reverted", 503);
      return { txHash };
    },
  };
}

export interface HnsParentDsRecord {
  readonly keyTag: number;
  readonly algorithm: number;
  readonly digestType: number;
  readonly digest: string;
}

export interface HnsParentObservationLike {
  readonly synced: boolean;
  readonly rootExists: boolean;
  readonly nameState: string;
  readonly chainHeight: number;
  readonly bestBlockHash: string;
  readonly dsRecords: readonly HnsParentDsRecord[];
}

export interface HnsNamespaceAuthorizationState {
  readonly active: boolean;
  readonly authorizationHash: Hex;
  readonly authorizationRevision: bigint;
  readonly expectedDsKeyTags?: readonly number[];
}

export interface CreateHnsControlObserverOptions {
  readonly client: PublicClient;
  readonly observeParent: (tld: string) => Promise<HnsParentObservationLike>;
  readonly readNamespaceAuthorization: (input: {
    readonly registry: Address;
    readonly namespaceId: Hex;
    readonly safeBlockNumber: bigint;
  }) => Promise<HnsNamespaceAuthorizationState | undefined>;
}

export function createHnsControlObserver(
  options: CreateHnsControlObserverOptions,
): (context: HnsProbeContext) => Promise<HnsControlProbeResult> {
  return async (context: HnsProbeContext): Promise<HnsControlProbeResult> => {
    const [registrySource, registryCode] = await Promise.all([
      options.client.readContract({
        address: context.profile.directory,
        abi: directoryV3Abi,
        functionName: "registrySource",
        args: [context.registry],
        blockNumber: context.safeBlockNumber,
      }),
      options.client.getCode({
        address: context.registry,
        blockNumber: context.safeBlockNumber,
      }),
    ]);
    if (
      !registryCode ||
      registrySource.runtimeCodeHash === zeroHash ||
      keccak256(registryCode).toLowerCase() !==
        registrySource.runtimeCodeHash.toLowerCase()
    ) {
      return Object.freeze({
        kind: "unavailable",
        reason: "hns_registry_not_admitted",
      });
    }

    let parent: HnsParentObservationLike;
    try {
      parent = await options.observeParent(context.tld);
    } catch (error) {
      return Object.freeze({
        kind: "unavailable",
        reason: `hsd_observe_error:${error instanceof Error ? error.message : String(error)}`,
      });
    }
    if (parent.synced !== true) {
      return Object.freeze({
        kind: "unavailable",
        reason: "hsd_not_synced",
      });
    }
    if (!parent.rootExists || parent.nameState !== "CLOSED") {
      const reason = `confirmed_loss:hns_name_state_${parent.nameState.toLowerCase()}`;
      return Object.freeze({
        kind: "confirmed_loss",
        reason,
        reasonSha256: hashText(
          canonical({
            reason,
            communityId: context.profile.communityId,
            tld: context.tld,
            namespaceId: context.expectedNamespaceId,
            rootExists: parent.rootExists,
            nameState: parent.nameState,
          }),
        ),
      });
    }

    let auth: HnsNamespaceAuthorizationState | undefined;
    try {
      auth = await options.readNamespaceAuthorization({
        registry: context.registry,
        namespaceId: context.expectedNamespaceId,
        safeBlockNumber: context.safeBlockNumber,
      });
    } catch (error) {
      return Object.freeze({
        kind: "unavailable",
        reason: `hns_authorization_read_error:${error instanceof Error ? error.message : String(error)}`,
      });
    }
    if (!auth) {
      return Object.freeze({
        kind: "unavailable",
        reason: "hns_authorization_unavailable",
      });
    }
    if (
      !auth.active ||
      auth.authorizationHash === zeroHash ||
      auth.authorizationRevision <= 0n
    ) {
      const reason = "confirmed_loss:hns_namespace_authorization_inactive";
      return Object.freeze({
        kind: "confirmed_loss",
        reason,
        reasonSha256: hashText(
          canonical({
            reason,
            communityId: context.profile.communityId,
            tld: context.tld,
            registry: context.registry,
            namespaceId: context.expectedNamespaceId,
            active: auth.active,
            authorizationRevision: String(auth.authorizationRevision),
          }),
        ),
      });
    }

    if (auth.expectedDsKeyTags && auth.expectedDsKeyTags.length > 0) {
      const observedKeyTags = new Set(parent.dsRecords.map((record) => record.keyTag));
      const missing = auth.expectedDsKeyTags.filter((tag) => !observedKeyTags.has(tag));
      if (missing.length > 0) {
        const reason = "confirmed_loss:hns_expected_ds_missing";
        return Object.freeze({
          kind: "confirmed_loss",
          reason,
          reasonSha256: hashText(
            canonical({
              reason,
              communityId: context.profile.communityId,
              tld: context.tld,
              namespaceId: context.expectedNamespaceId,
              expectedDsKeyTags: [...auth.expectedDsKeyTags],
              observedDsKeyTags: [...observedKeyTags].sort((a, b) => a - b),
            }),
          ),
        });
      }
    }

    if (!Number.isSafeInteger(parent.chainHeight) || parent.chainHeight <= 0) {
      return Object.freeze({
        kind: "unavailable",
        reason: "invalid_hns_chain_height",
      });
    }
    const rawBlockHash = parent.bestBlockHash.startsWith("0x")
      ? parent.bestBlockHash.toLowerCase()
      : `0x${parent.bestBlockHash.toLowerCase()}`;
    let hnsBlockHash: Hex;
    let authorizationHash: Hex;
    try {
      hnsBlockHash = sharedBytes32(rawBlockHash);
      authorizationHash = sharedBytes32(auth.authorizationHash.toLowerCase());
    } catch {
      return Object.freeze({
        kind: "unavailable",
        reason: "invalid_hns_observation_digest",
      });
    }

    const hnsHeight = BigInt(parent.chainHeight);
    const evidenceSha256 = hashText(
      canonical({
        schema: "pirate.hns-recheck-evidence/1",
        chainId: context.profile.chainId,
        directory: context.profile.directory,
        communityId: context.profile.communityId,
        registry: context.registry,
        tld: context.tld,
        namespaceId: context.expectedNamespaceId,
        hnsHeight: String(hnsHeight),
        hnsBlockHash,
        namespaceAuthorizationHash: authorizationHash,
        namespaceAuthorizationRevision: String(auth.authorizationRevision),
        dsRecords: parent.dsRecords.map((record) => ({
          keyTag: record.keyTag,
          algorithm: record.algorithm,
          digestType: record.digestType,
          digest: record.digest.toLowerCase(),
        })),
        observedAt: String(context.safeBlockTimestamp),
      }),
    );

    return Object.freeze({
      kind: "verified",
      hnsHeight,
      hnsBlockHash,
      namespaceId: context.expectedNamespaceId,
      namespaceAuthorizationHash: authorizationHash,
      namespaceAuthorizationRevision: auth.authorizationRevision,
      observedAt: context.safeBlockTimestamp,
      evidenceSha256,
    });
  };
}

export interface DirectoryBoundCommunityRecord {
  readonly communityId: Hex;
  readonly communityKey: Hex;
  readonly installationId: Hex;
  readonly blockNumber: bigint;
}

export const DEFAULT_ENUMERATE_CHUNK_SIZE = 10_000n;

const COMMUNITY_BOUND_EVENT = {
  type: "event",
  name: "CommunityBound",
  inputs: [
    { name: "communityId", type: "bytes32", indexed: true },
    {
      name: "binding",
      type: "tuple",
      indexed: false,
      components: [
        { name: "communityKey", type: "bytes32" },
        { name: "installationId", type: "bytes32" },
      ],
    },
  ],
  anonymous: false,
} as const;

export async function enumerateDirectoryCommunityIds(
  client: PublicClient,
  input: {
    readonly directory: Address;
    readonly deploymentBlock: bigint;
    readonly toBlock?: bigint;
    readonly chunkSize?: bigint;
  },
): Promise<readonly DirectoryBoundCommunityRecord[]> {
  const directory = address(input.directory.toLowerCase());
  insist(input.deploymentBlock >= 0n, "invalid_deployment_block");
  const chunkSize = input.chunkSize ?? DEFAULT_ENUMERATE_CHUNK_SIZE;
  insist(chunkSize > 0n, "invalid_enumerate_chunk_size");

  let endBlock: bigint;
  if (input.toBlock !== undefined) {
    endBlock = input.toBlock;
  } else {
    const safe = await client.getBlock({ blockTag: "safe" });
    insist(typeof safe.number === "bigint", "directory_safe_block_unavailable", 503);
    endBlock = safe.number;
  }
  if (endBlock < input.deploymentBlock) return Object.freeze([]);

  const seen = new Map<string, DirectoryBoundCommunityRecord>();
  for (
    let fromBlock = input.deploymentBlock;
    fromBlock <= endBlock;
    fromBlock += chunkSize
  ) {
    const toBlock =
      fromBlock + chunkSize - 1n < endBlock ? fromBlock + chunkSize - 1n : endBlock;
    const logs = await client.getLogs({
      address: directory,
      event: COMMUNITY_BOUND_EVENT,
      fromBlock,
      toBlock,
      strict: true,
    });
    for (const log of logs) {
      const communityId = log.args.communityId.toLowerCase();
      if (seen.has(communityId)) continue;
      seen.set(
        communityId,
        Object.freeze({
          communityId: sharedBytes32(communityId),
          communityKey: sharedBytes32(log.args.binding.communityKey.toLowerCase()),
          installationId: sharedBytes32(log.args.binding.installationId.toLowerCase()),
          blockNumber: log.blockNumber ?? fromBlock,
        }),
      );
    }
  }
  return Object.freeze([...seen.values()]);
}

export interface BuildDirectoryRecheckCommunityInput {
  readonly profile: Web2DirectoryProfile;
  readonly web2?: Readonly<{
    expectedOrigin: string;
    probeOrigin?: string;
    recheckIntervalSeconds?: bigint;
    renewBeforeExpirySeconds?: bigint;
    validitySeconds?: bigint;
    probeTimeoutMs?: number;
    allowAutoRevoke?: boolean;
  }>;
  readonly hns?: Readonly<{
    tld: string;
    registry: Address;
    recheckIntervalSeconds?: bigint;
    renewBeforeExpirySeconds?: bigint;
    validitySeconds?: bigint;
    allowAutoRevoke?: boolean;
  }>;
}

export interface BuildDirectoryRecheckConfigInput {
  readonly chainId: 6343 | 31337;
  readonly rpcUrl: string;
  readonly pollIntervalSeconds?: number;
  readonly stateFilePath?: string;
  readonly verifiers: Readonly<{
    web2SignerAddress?: Address;
    hnsSignerAddress?: Address;
  }>;
  readonly communities: readonly BuildDirectoryRecheckCommunityInput[];
}

export interface DirectoryRecheckConfigDocument {
  readonly schema: "pirate.directory-recheck-config/1";
  readonly chainId: 6343 | 31337;
  readonly rpcUrl: string;
  readonly pollIntervalSeconds: number;
  readonly stateFilePath?: string;
  readonly verifiers: Readonly<{
    web2SignerAddress?: Address;
    hnsSignerAddress?: Address;
  }>;
  readonly communities: readonly Readonly<{
    profile: ReturnType<typeof web2ProfileDocument>;
    web2?: Readonly<{
      expectedOrigin: string;
      probeOrigin?: string;
      recheckIntervalSeconds: string;
      renewBeforeExpirySeconds: string;
      validitySeconds: string;
      probeTimeoutMs: number;
      allowAutoRevoke: boolean;
    }>;
    hns?: Readonly<{
      tld: string;
      registry: Address;
      recheckIntervalSeconds: string;
      renewBeforeExpirySeconds: string;
      validitySeconds: string;
      allowAutoRevoke: boolean;
    }>;
  }>[];
}

function validateConfigUrl(
  raw: string,
  chainId: 6343 | 31337,
  requireOriginOnly: boolean,
  invalidCode: string,
  insecureCode: string,
): string {
  const value = text(raw, 512);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CommunityError(invalidCode);
  }
  insist(
    !url.username && !url.password && (!requireOriginOnly || url.origin === value),
    invalidCode,
  );
  if (url.protocol === "https:") return value;
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  insist(chainId === 31337 && url.protocol === "http:" && loopback, insecureCode);
  return value;
}

export function buildDirectoryRecheckConfig(
  input: BuildDirectoryRecheckConfigInput,
): DirectoryRecheckConfigDocument {
  const chainId = chain(input.chainId);
  const rpcUrl = validateConfigUrl(
    input.rpcUrl,
    chainId,
    false,
    "invalid_rpc_url",
    "insecure_rpc_url",
  );
  const pollIntervalSeconds = integer(input.pollIntervalSeconds ?? 300, 1, 86_400);
  const stateFilePath =
    input.stateFilePath === undefined ? undefined : text(input.stateFilePath, 1024);
  const web2SignerAddress =
    input.verifiers.web2SignerAddress === undefined
      ? undefined
      : address(input.verifiers.web2SignerAddress.toLowerCase());
  const hnsSignerAddress =
    input.verifiers.hnsSignerAddress === undefined
      ? undefined
      : address(input.verifiers.hnsSignerAddress.toLowerCase());
  if (web2SignerAddress && hnsSignerAddress) {
    insist(web2SignerAddress !== hnsSignerAddress, "verifier_role_separation_required");
  }
  insist(input.communities.length > 0, "recheck_communities_required");

  let anyWeb2 = false;
  let anyHns = false;
  const communities = input.communities.map((entry) => {
    const profile = validateWeb2Profile(entry.profile);
    insist(profile.chainId === chainId, "community_chain_id_mismatch");
    insist(entry.web2 !== undefined || entry.hns !== undefined, "community_track_required");

    let web2: DirectoryRecheckConfigDocument["communities"][number]["web2"];
    if (entry.web2 !== undefined) {
      anyWeb2 = true;
      const validitySeconds =
        entry.web2.validitySeconds ?? MAX_WEB2_VERIFICATION_AGE_SECONDS;
      const recheckIntervalSeconds =
        entry.web2.recheckIntervalSeconds ?? DEFAULT_WEB2_RECHECK_INTERVAL_SECONDS;
      const renewBeforeExpirySeconds =
        entry.web2.renewBeforeExpirySeconds ?? DEFAULT_WEB2_RENEW_BEFORE_EXPIRY_SECONDS;
      insist(
        validitySeconds > 0n && validitySeconds <= MAX_WEB2_VERIFICATION_AGE_SECONDS,
        "invalid_web2_validity_seconds",
      );
      insist(
        recheckIntervalSeconds > 0n &&
          recheckIntervalSeconds <= MAX_WEB2_VERIFICATION_AGE_SECONDS,
        "invalid_web2_recheck_interval",
      );
      insist(
        renewBeforeExpirySeconds > 0n && renewBeforeExpirySeconds < validitySeconds,
        "invalid_web2_renewal_window",
      );
      const probeTimeoutMs = integer(
        entry.web2.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
        250,
        30_000,
      );
      const probeOrigin =
        entry.web2.probeOrigin === undefined
          ? undefined
          : validateConfigUrl(
              entry.web2.probeOrigin,
              chainId,
              true,
              "invalid_probe_origin",
              "insecure_probe_origin",
            );
      web2 = Object.freeze({
        expectedOrigin: httpsOrigin(entry.web2.expectedOrigin),
        ...(probeOrigin ? { probeOrigin } : {}),
        recheckIntervalSeconds: String(recheckIntervalSeconds),
        renewBeforeExpirySeconds: String(renewBeforeExpirySeconds),
        validitySeconds: String(validitySeconds),
        probeTimeoutMs,
        allowAutoRevoke: entry.web2.allowAutoRevoke === true,
      });
    }

    let hns: DirectoryRecheckConfigDocument["communities"][number]["hns"];
    if (entry.hns !== undefined) {
      anyHns = true;
      const validitySeconds =
        entry.hns.validitySeconds ?? MAX_HNS_VERIFICATION_AGE_SECONDS;
      const recheckIntervalSeconds =
        entry.hns.recheckIntervalSeconds ?? DEFAULT_HNS_RECHECK_INTERVAL_SECONDS;
      const renewBeforeExpirySeconds =
        entry.hns.renewBeforeExpirySeconds ?? DEFAULT_HNS_RENEW_BEFORE_EXPIRY_SECONDS;
      insist(
        validitySeconds > 0n && validitySeconds <= MAX_HNS_VERIFICATION_AGE_SECONDS,
        "invalid_hns_validity_seconds",
      );
      insist(
        recheckIntervalSeconds > 0n &&
          recheckIntervalSeconds <= MAX_HNS_VERIFICATION_AGE_SECONDS,
        "invalid_hns_recheck_interval",
      );
      insist(
        renewBeforeExpirySeconds > 0n && renewBeforeExpirySeconds < validitySeconds,
        "invalid_hns_renewal_window",
      );
      hns = Object.freeze({
        tld: canonicalTld(entry.hns.tld),
        registry: address(entry.hns.registry.toLowerCase()),
        recheckIntervalSeconds: String(recheckIntervalSeconds),
        renewBeforeExpirySeconds: String(renewBeforeExpirySeconds),
        validitySeconds: String(validitySeconds),
        allowAutoRevoke: entry.hns.allowAutoRevoke === true,
      });
    }

    return Object.freeze({
      profile: web2ProfileDocument(profile),
      ...(web2 ? { web2 } : {}),
      ...(hns ? { hns } : {}),
    });
  });

  if (anyWeb2) insist(web2SignerAddress, "web2_signer_address_required");
  if (anyHns) insist(hnsSignerAddress, "hns_signer_address_required");

  return Object.freeze({
    schema: "pirate.directory-recheck-config/1",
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
