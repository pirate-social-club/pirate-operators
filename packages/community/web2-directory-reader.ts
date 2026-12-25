import {
  BlockNotFoundError,
  decodeEventLog,
  keccak256,
  TransactionReceiptNotFoundError,
  type Address,
  type ContractFunctionReturnType,
  type Hex,
  type PublicClient,
} from "viem";
import { canonical, CommunityError, hashText, insist, object } from "./common.ts";
import { fetchPublicIpfs, type IpfsTransport, type PublicIpfsCache } from "./ipfs.ts";
import {
  authenticateConfigurationLog,
  type ConfigurationLog,
} from "./directory-reader.ts";
import { configurationLogPages } from "./directory-log-pages.ts";
import { proofsAtOnce } from "./chain.ts";
import {
  CONFIGURATION_PAGE_SIZE,
  type ConfigurationEvidence,
} from "./directory-checkpoint.ts";
import type {
  Web2HistoryCheckpoint,
  Web2HistoryCheckpoints,
} from "./web2-directory-checkpoint.ts";
import {
  directoryV3Abi,
  validateWeb2Profile,
  web2Binding,
  type Web2DirectoryProfile,
} from "./web2-directory.ts";
import {
  advanceWeb2Configuration,
  assertWeb2Origin,
  validateWeb2Configuration,
  web2ConfigurationState,
  type Web2CommunityConfig,
} from "./web2-config-manifest.ts";
import { sharedBytes32 } from "./shared-identity.ts";

type Web2Lease = ContractFunctionReturnType<
  typeof directoryV3Abi,
  "view",
  "getWeb2Verification"
>;
type HnsLease = ContractFunctionReturnType<
  typeof directoryV3Abi,
  "view",
  "getHnsAttachment"
>;

interface ProofAuthoritySnapshot {
  readonly verifier: Address;
  readonly generation: bigint;
  readonly invalidatedAt: bigint;
}

export interface Web2EligibilityPolicy {
  /** Trusted service Unix-seconds clock, sampled again after all reads. */
  now: () => bigint;
  /** Explicit service policy, not a refresh interval or an implicit live default. */
  maxSafeBlockAgeSeconds: bigint;
}

export interface Web2VerificationSnapshot {
  readonly schema: "pirate.directory-verification-snapshot/2";
  readonly profile: Readonly<Web2DirectoryProfile>;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly blockTimestamp: bigint;
  readonly capturedAt: bigint;
  readonly listedAtBlock: boolean;
  readonly listingRevision: bigint;
  readonly discoverableAtBlock: boolean;
  readonly web2: Readonly<{
    verifiedAtBlock: boolean;
    revision: bigint;
    acceptedGeneration: bigint;
    authority: Readonly<ProofAuthoritySnapshot>;
    proof: Web2Lease[1];
  }>;
  readonly hns: Readonly<{
    verifiedAtBlock: boolean;
    revision: bigint;
    acceptedGeneration: bigint;
    authority: Readonly<ProofAuthoritySnapshot>;
    proof: HnsLease[1];
  }>;
}

function currentProofAuthority(
  acceptedGeneration: bigint,
  observedAt: bigint,
  authority: ProofAuthoritySnapshot,
) {
  return (
    acceptedGeneration === authority.generation &&
    (authority.generation === 1n || observedAt > authority.invalidatedAt)
  );
}

function queryTime(value: unknown): asserts value is bigint {
  insist(
    typeof value === "bigint" && value >= 0n,
    "invalid_directory_query_time",
  );
}
function maximumSafeAge(value: unknown): asserts value is bigint {
  insist(
    typeof value === "bigint" && value >= 0n && value < 2n ** 64n,
    "explicit_directory_freshness_policy_required",
  );
}

/** Re-evaluate an authenticated in-process snapshot at each use. This does not
 * authenticate serialized/untrusted cache input or prove changes after its block. */
export function evaluateWeb2Eligibility(
  snapshot: Web2VerificationSnapshot,
  evaluatedAt: bigint,
  maxSafeBlockAgeSeconds: bigint,
) {
  queryTime(evaluatedAt);
  maximumSafeAge(maxSafeBlockAgeSeconds);
  if (
    evaluatedAt < snapshot.capturedAt ||
    evaluatedAt < snapshot.blockTimestamp
  ) {
    return Object.freeze({
      status: "unavailable" as const,
      reason: "query_clock_behind_snapshot" as const,
      evaluatedAt,
    });
  }
  const safeBlockAgeSeconds = evaluatedAt - snapshot.blockTimestamp;
  if (safeBlockAgeSeconds > maxSafeBlockAgeSeconds) {
    return Object.freeze({
      status: "unavailable" as const,
      reason: "safe_block_stale" as const,
      evaluatedAt,
      safeBlockAgeSeconds,
    });
  }
  const web2Verified =
    snapshot.web2.verifiedAtBlock &&
    currentProofAuthority(
      snapshot.web2.acceptedGeneration,
      snapshot.web2.proof.observedAt,
      snapshot.web2.authority,
    ) &&
    evaluatedAt < snapshot.web2.proof.validUntil;
  const hnsVerified =
    snapshot.hns.verifiedAtBlock &&
    currentProofAuthority(
      snapshot.hns.acceptedGeneration,
      snapshot.hns.proof.observedAt,
      snapshot.hns.authority,
    ) &&
    evaluatedAt < snapshot.hns.proof.validUntil;
  return Object.freeze({
    status: "available" as const,
    evaluatedAt,
    safeBlockAgeSeconds,
    web2Verified,
    hnsVerified,
    discoverable: snapshot.listedAtBlock && (web2Verified || hnsVerified),
  });
}

type InitialRegistration = Pick<ConfigurationLog, "transactionHash" | "blockHash" | "blockNumber">;

// Explicit V3 reader. Bounded pages, no lifetime cap, no V1/V2 cache/schema
// fallback. Without a checkpoint it searches from the deployment block.
export async function readWeb2Community(
  client: PublicClient,
  profile: Web2DirectoryProfile,
  policy: Web2EligibilityPolicy,
  send?: IpfsTransport,
  /** Verified configuration bytes only; every chain read stays live. */
  cache?: PublicIpfsCache,
  /** Where an earlier complete read ended; it only narrows the event search. */
  checkpoints?: Web2HistoryCheckpoints,
  blockTag: "safe" | "latest" = "safe",
  initialRegistration?: InitialRegistration,
) {
  const p = validateWeb2Profile(profile);
  // A provisional event is never a checkpoint for this or any future read.
  // A verified original can narrow today's live search. Reprove revision
  // one from the chain, including its receipt, on every attempt.
  if (blockTag === "latest")
    return readDirectory(client, p, policy, blockTag, send, cache, undefined, undefined,
      initialRegistration && { ...initialRegistration });
  const saved = checkpoints?.load(p);
  if (saved)
    try {
      return await readDirectory(client, p, policy, blockTag, send, cache, checkpoints, saved);
    } catch (error) {
      // A refusal may only mean the chain replaced what was retained. Forget
      // it and let a search from the deployment block decide, so a checkpoint
      // can neither grant nor refuse anything the full search would not. A
      // transport failure proves nothing about the checkpoint and keeps it.
      if (
        !(error instanceof CommunityError) &&
        !(error instanceof TransactionReceiptNotFoundError) &&
        !(error instanceof BlockNotFoundError)
      )
        throw error;
      checkpoints!.discard(p);
    }
  return readDirectory(client, p, policy, blockTag, send, cache, checkpoints);
}

const eventIdentity = (log: ConfigurationLog) =>
  `${log.blockHash}:${log.transactionHash}:${log.logIndex}`;

/** Cold reads prefetch the first page. Warm reads prove the retained events
 * before searching from the checkpoint block, inclusive, for any tail. */
async function* historyPages(
  client: PublicClient,
  p: Web2DirectoryProfile,
  through: bigint,
  resume: Web2HistoryCheckpoint | undefined,
  retained: readonly ConfigurationLog[],
  completeAtHead: boolean,
  cold?: {
    first: Promise<IteratorResult<ConfigurationLog[]>>;
    rest: AsyncGenerator<ConfigurationLog[]>;
  },
): AsyncGenerator<readonly ConfigurationLog[]> {
  if (cold) {
    const first = await cold.first;
    if (!first.done) yield first.value;
    for await (const page of cold.rest) yield page;
    return;
  }
  yield retained;
  // The caller has now authenticated every retained revision in order.
  // Only an exact, complete match has no remaining blocks or events to find.
  if (completeAtHead) return;
  const known = new Set(retained.map(eventIdentity));
  const from = !resume
    ? p.deploymentBlock
    : resume.through < through
      ? resume.through
      : through;
  for await (const page of configurationLogPages(client, p, from, through))
    yield page.filter((log) => !known.has(eventIdentity(log)));
}

async function readDirectory(
  client: PublicClient,
  p: Web2DirectoryProfile,
  policy: Web2EligibilityPolicy,
  blockTag: "safe" | "latest",
  send?: IpfsTransport,
  cache?: PublicIpfsCache,
  checkpoints?: Web2HistoryCheckpoints,
  resume?: Web2HistoryCheckpoint,
  registration?: InitialRegistration,
) {
  // Own the policy before awaits; a concurrent caller cannot replace it midway.
  const now = policy?.now,
    maxSafeBlockAgeSeconds = policy?.maxSafeBlockAgeSeconds;
  insist(typeof now === "function", "explicit_directory_query_clock_required");
  maximumSafeAge(maxSafeBlockAgeSeconds);
  const startedAt = now();
  queryTime(startedAt);
  const [chainIdResult, safeResult] = await Promise.allSettled([
    client.getChainId(),
    client.getBlock({ blockTag }),
  ]);
  if (chainIdResult.status === "rejected") throw chainIdResult.reason;
  insist(chainIdResult.value === p.chainId, "wrong_application_chain", 503);
  if (safeResult.status === "rejected") throw safeResult.reason;
  const safe = safeResult.value;
  insist(
    typeof safe.number === "bigint" &&
      safe.number >= p.deploymentBlock &&
      typeof safe.timestamp === "bigint" &&
      safe.timestamp >= 0n,
    "directory_not_confirmed",
    503,
  );
  const through = safe.number,
    safeHash = sharedBytes32(safe.hash),
    blockTimestamp = safe.timestamp;
  if (registration) {
    insist(registration.blockNumber >= p.deploymentBlock, "directory_registration_event_mismatch", 503);
    if (registration.blockNumber > through) {
      const error = new CommunityError("directory_registration_event_mismatch", 503);
      error.cause = { reason: "registration_ahead_of_head" as const };
      throw error;
    }
  }
  const cleanup = {
    registration,
    background: [] as Promise<unknown>[],
    pinnedReads: undefined as readonly unknown[] | undefined,
    pinnedSettled: false,
    coldRest: !resume
      ? configurationLogPages(client, p, registration?.blockNumber ?? p.deploymentBlock, through)
      : undefined,
  };
  try {
    return await readDirectoryAtSafeHead(
      client,
      p,
      now,
      maxSafeBlockAgeSeconds,
      startedAt,
      through,
      safeHash,
      blockTimestamp,
      cleanup,
      send,
      cache,
      checkpoints,
      resume,
    );
  } finally {
    if (!cleanup.pinnedSettled && cleanup.pinnedReads)
      await Promise.allSettled(cleanup.pinnedReads);
    if (cleanup.background.length > 0)
      await Promise.allSettled(cleanup.background);
    if (cleanup.coldRest)
      await cleanup.coldRest.return(undefined).catch(() => {});
  }
}

async function readDirectoryAtSafeHead(
  client: PublicClient,
  p: Web2DirectoryProfile,
  now: () => bigint,
  maxSafeBlockAgeSeconds: bigint,
  startedAt: bigint,
  through: bigint,
  safeHash: Hex,
  blockTimestamp: bigint,
  cleanup: {
    registration?: InitialRegistration;
    background: Promise<unknown>[];
    pinnedReads: readonly unknown[] | undefined;
    pinnedSettled: boolean;
    coldRest: AsyncGenerator<ConfigurationLog[]> | undefined;
  },
  send?: IpfsTransport,
  cache?: PublicIpfsCache,
  checkpoints?: Web2HistoryCheckpoints,
  resume?: Web2HistoryCheckpoint,
) {
  const request = {
    address: p.directory,
    abi: directoryV3Abi,
    args: [p.communityId],
    blockNumber: through,
  } as const;
  const authorityRequest = {
    address: p.directory,
    abi: directoryV3Abi,
    blockNumber: through,
  } as const;
  // A load-balanced node may answer from behind the checkpoint. Its own state
  // and receipts still bound every retained event at or below its head.
  const anchor = resume && resume.through <= through ? resume : undefined;
  const retained = (resume?.logs ?? []).filter(
    (log) => log.blockNumber <= through,
  );
  // Single-attempt slot for the previous historical block, keyed by height and
  // hash. Valid events are sorted, so one slot captures adjacent same-block
  // sharing without retaining history. Never used for safe head, final head
  // confirmation, repeat reads, or cold retries.
  let previousHistorical:
    | {
        blockNumber: bigint;
        blockHash: Hex;
        block: ReturnType<PublicClient["getBlock"]>;
        code: ReturnType<PublicClient["getCode"]>;
      }
    | undefined;
  const proveConfigurationLog = async (log: ConfigurationLog) => {
    const receiptPromise = client.getTransactionReceipt({
      hash: log.transactionHash,
    });
    const sameSlot =
      previousHistorical &&
      previousHistorical.blockNumber === log.blockNumber &&
      previousHistorical.blockHash === log.blockHash;
    const blockPromise = sameSlot
      ? previousHistorical!.block
      : client.getBlock({ blockNumber: log.blockNumber });
    const codePromise = sameSlot
      ? previousHistorical!.code
      : client.getCode({ address: p.directory, blockNumber: log.blockNumber });
    if (!sameSlot) {
      previousHistorical = {
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        block: blockPromise,
        code: codePromise,
      };
    }
    const [receiptResult, blockResult, codeResult] = await Promise.allSettled([
      receiptPromise,
      blockPromise,
      codePromise,
    ]);
    if (receiptResult.status === "rejected") throw receiptResult.reason;
    if (blockResult.status === "rejected") throw blockResult.reason;
    if (codeResult.status === "rejected") throw codeResult.reason;
    const settledClient = Object.create(client, {
      getTransactionReceipt: {
        enumerable: true,
        value: (args?: { hash?: Hex }) =>
          args?.hash === log.transactionHash
            ? Promise.resolve(receiptResult.value)
            : client.getTransactionReceipt(
                args as Parameters<PublicClient["getTransactionReceipt"]>[0],
              ),
      },
      getBlock: {
        enumerable: true,
        value: (args?: { blockNumber?: bigint }) =>
          args?.blockNumber === log.blockNumber
            ? Promise.resolve(blockResult.value)
            : client.getBlock(args as Parameters<PublicClient["getBlock"]>[0]),
      },
    }) as PublicClient;
    const receipt = await authenticateConfigurationLog(settledClient, p, log);
    return [receipt, codeResult.value] as const;
  };
  const track = <T>(promise: Promise<T>): Promise<T> => {
    promise.catch(() => {});
    cleanup.background.push(promise);
    return promise;
  };
  const cold = cleanup.coldRest
    ? { first: track(cleanup.coldRest.next()), rest: cleanup.coldRest }
    : undefined;
  const firstRetained =
    resume &&
    retained.length > 0 &&
    retained[0]!.args.communityId === p.communityId &&
    retained[0]!.args.revision === 1n &&
    retained[0]!.blockNumber >= p.deploymentBlock &&
    retained[0]!.blockNumber <= through
      ? retained[0]!
      : undefined;
  const firstRetainedProof = firstRetained
    ? track(proveConfigurationLog(firstRetained))
    : undefined;
  // A batching client proves a page of revisions at a time. They are still judged in order.
  const revisionProofs = proofsAtOnce(client, CONFIGURATION_PAGE_SIZE);
  function* provedInOrder(page: readonly ConfigurationLog[]) {
    for (let at = 0; at < page.length; at += revisionProofs)
      yield* page
        .slice(at, at + revisionProofs)
        .map(
          (log) =>
            [
              log,
              firstRetainedProof && log === firstRetained
                ? firstRetainedProof
                : track(proveConfigurationLog(log)),
            ] as const,
        );
  }
  const pinned = [
    client.getCode({ address: p.directory, blockNumber: through }),
    client.readContract({ ...request, functionName: "getCommunity" }),
    client.readContract({ ...request, functionName: "getBinding" }),
    client.readContract({ ...request, functionName: "getOrigin" }),
    client.readContract({ ...request, functionName: "isDiscoverable" }),
    client.readContract({ ...request, functionName: "isWeb2Verified" }),
    client.readContract({ ...request, functionName: "isHnsVerified" }),
    client.readContract({ ...request, functionName: "getWeb2Verification" }),
    client.readContract({ ...request, functionName: "getHnsAttachment" }),
    client.readContract({
      ...authorityRequest,
      functionName: "getWeb2ProofAuthority",
    }),
    client.readContract({
      ...authorityRequest,
      functionName: "getHnsProofAuthority",
    }),
    client.readContract({ ...request, functionName: "getWeb2ProofGeneration" }),
    client.readContract({ ...request, functionName: "getHnsProofGeneration" }),
    anchor && client.getBlock({ blockNumber: anchor.through }),
  ] as const;
  cleanup.pinnedReads = pinned;
  const [
    code,
    row,
    binding,
    origin,
    discoverable,
    web2Verified,
    hnsVerified,
    web2Lease,
    hnsLease,
    web2AuthorityRow,
    hnsAuthorityRow,
    web2AcceptedGeneration,
    hnsAcceptedGeneration,
    anchorBlock,
  ] = await Promise.all(pinned);
  cleanup.pinnedSettled = true;
  const web2Authority = Object.freeze({
    verifier: web2AuthorityRow[0],
    generation: web2AuthorityRow[1],
    invalidatedAt: web2AuthorityRow[2],
  });
  const hnsAuthority = Object.freeze({
    verifier: hnsAuthorityRow[0],
    generation: hnsAuthorityRow[1],
    invalidatedAt: hnsAuthorityRow[2],
  });
  insist(
    code &&
      keccak256(code) === p.directoryCodeHash &&
      canonical(binding) === canonical(web2Binding(p)),
    "directory_binding_changed",
    503,
  );
  insist(
    web2Authority.generation > 0n &&
      hnsAuthority.generation > 0n &&
      web2Authority.invalidatedAt <= blockTimestamp &&
      hnsAuthority.invalidatedAt <= blockTimestamp &&
      web2AcceptedGeneration <= web2Authority.generation &&
      hnsAcceptedGeneration <= hnsAuthority.generation &&
      discoverable === (row.listed && (web2Verified || hnsVerified)) &&
      (!web2Verified ||
        (web2Lease[0] > 0n &&
          currentProofAuthority(
            web2AcceptedGeneration,
            web2Lease[1].observedAt,
            web2Authority,
          ) &&
          web2Lease[1].observedAt <= blockTimestamp &&
          blockTimestamp < web2Lease[1].validUntil)) &&
      (!hnsVerified ||
        (hnsLease[0] > 0n &&
          currentProofAuthority(
            hnsAcceptedGeneration,
            hnsLease[1].observedAt,
            hnsAuthority,
          ) &&
          hnsLease[1].observedAt <= blockTimestamp &&
          blockTimestamp < hnsLease[1].validUntil)),
    "directory_verification_snapshot_mismatch",
    503,
  );
  insist(
    row.configurationRevision > 0n &&
      row.configurationRevision <= BigInt(Number.MAX_SAFE_INTEGER),
    "invalid_directory_configuration",
    503,
  );
  // At the same height the safe tag and numeric read must agree with each
  // other as well as the checkpoint, even if all events predate that block.
  const atHead = anchor?.through === through;
  insist(
    !anchor ||
      (anchorBlock?.number === anchor.through &&
        anchorBlock.hash === anchor.blockHash &&
        (!atHead || anchor.blockHash === safeHash)),
    "directory_checkpoint_reorganized",
    503,
  );
  const completeAtHead =
    atHead &&
    retained.length === anchor.logs.length &&
    BigInt(retained.length) === row.configurationRevision;
  const state = web2ConfigurationState();
  const history: Web2CommunityConfig[] = [];
  const verified: ConfigurationLog[] = [];
  let last: ConfigurationLog | undefined;
  let configurationEvidence: ConfigurationEvidence | undefined;
  for await (const page of historyPages(
    client,
    p,
    through,
    resume,
    retained,
    completeAtHead,
    cold,
  ))
    for (const [log, proof] of provedInOrder(page)) {
      insist(
        log.args.communityId === p.communityId &&
          log.args.revision ===
            BigInt((state.last?.configurationRevision ?? 0) + 1) &&
          log.blockNumber >= p.deploymentBlock &&
          log.blockNumber <= through &&
          (!last ||
            log.blockNumber > last.blockNumber ||
            (log.blockNumber === last.blockNumber &&
              log.logIndex > last.logIndex)),
        "configuration_history_conflict",
        503,
      );
      const [receipt, historicalCode] = await proof;
      insist(
        historicalCode && keccak256(historicalCode) === p.directoryCodeHash,
        "directory_code_changed",
        503,
      );
      const { bytes } = await fetchPublicIpfs(
        log.args.uri,
        log.args.sha256Digest,
        65536,
        send,
        cache,
      );
      const document = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes),
        raw = object(JSON.parse(document));
      insist(document === canonical(raw), "configuration_not_canonical", 503);
      const c = validateWeb2Configuration(raw, p),
        a = log.args;
      insist(
        c.configurationRevision === Number(a.revision) &&
          c.controller === a.controller.toLowerCase() &&
          c.publisher === a.publisher.toLowerCase() &&
          c.operatorPayments === a.operatorPayments.toLowerCase() &&
          c.learningRecords === a.learningRecords.toLowerCase(),
        "configuration_event_mismatch",
        503,
      );
      const origins: { sha256Digest: Hex }[] = [];
      for (const event of receipt.logs) {
        if (event.address.toLowerCase() !== p.directory) continue;
        let decoded;
        try {
          decoded = decodeEventLog({
            abi: directoryV3Abi,
            eventName: "OriginConfigured",
            data: event.data,
            topics: event.topics,
            strict: true,
          });
        } catch {
          continue;
        }
        if (
          decoded.args.communityId !== p.communityId ||
          decoded.args.configurationRevision !== a.revision
        )
          continue;
        insist(
          event.removed !== true &&
            event.blockHash === log.blockHash &&
            event.transactionHash === log.transactionHash &&
            event.blockNumber === log.blockNumber,
          "origin_event_provenance_changed",
          503,
        );
        origins.push(decoded.args.origin);
      }
      insist(origins.length === 1, "origin_configuration_event_missing", 503);
      // This catches origin changes hidden in an ordinary configure or transfer.
      assertWeb2Origin(c, origins[0]!);
      advanceWeb2Configuration(state, c, log.blockNumber);
      history.push(c);
      // Retain only the latest exact public document/event. Consumers must not
      // substitute a safe-head block or a synthetic URI for its receipt proof.
      configurationEvidence = Object.freeze({
        document,
        log: Object.freeze({
          args: Object.freeze({
            communityId: a.communityId,
            revision: a.revision,
            controller: a.controller,
            publisher: a.publisher,
            operatorPayments: a.operatorPayments,
            learningRecords: a.learningRecords,
            sha256Digest: a.sha256Digest,
            uri: a.uri,
          }),
          blockNumber: log.blockNumber,
          blockHash: log.blockHash,
          transactionHash: log.transactionHash,
          logIndex: log.logIndex,
        }),
      });
      verified.push(configurationEvidence.log);
      last = log;
    }
  insist(
    state.last &&
      last &&
      configurationEvidence &&
      BigInt(state.last.configurationRevision) === row.configurationRevision,
    "configuration_history_missing",
    503,
  );
  const current = row.configuration,
    event = last.args;
  insist(
    current.sha256Digest === event.sha256Digest &&
      current.uri === event.uri &&
      current.controller.toLowerCase() === state.last.controller &&
      current.publisher.toLowerCase() === state.last.publisher &&
      current.operatorPayments.toLowerCase() === state.last.operatorPayments &&
      current.learningRecords.toLowerCase() === state.last.learningRecords &&
      hashText(canonical(state.last)) === current.sha256Digest,
    "directory_state_event_mismatch",
    503,
  );
  assertWeb2Origin(state.last, origin);
  const confirmation = await client.getBlock({ blockNumber: through });
  insist(
    confirmation.number === through &&
      confirmation.hash === safeHash &&
      confirmation.timestamp === blockTimestamp,
    "directory_chain_reorganized",
    503,
  );
  const capturedAt = now();
  queryTime(capturedAt);
  insist(capturedAt >= startedAt, "directory_query_clock_regressed", 503);
  if (cleanup.registration) {
    const first = verified[0], registration = cleanup.registration;
    insist(first && first.args.revision === 1n && first.blockNumber === registration.blockNumber &&
      first.blockHash === registration.blockHash && first.transactionHash === registration.transactionHash,
      "directory_registration_event_mismatch", 503);
  }
  checkpoints?.save(p, { through, blockHash: safeHash, logs: verified });
  const verificationSnapshot: Web2VerificationSnapshot = Object.freeze({
    schema: "pirate.directory-verification-snapshot/2",
    profile: p,
    blockNumber: through,
    blockHash: safeHash,
    blockTimestamp,
    capturedAt,
    listedAtBlock: row.listed,
    listingRevision: row.listingRevision,
    discoverableAtBlock: discoverable,
    web2: Object.freeze({
      verifiedAtBlock: web2Verified,
      revision: web2Lease[0],
      acceptedGeneration: web2AcceptedGeneration,
      authority: web2Authority,
      proof: Object.freeze({ ...web2Lease[1] }),
    }),
    hns: Object.freeze({
      verifiedAtBlock: hnsVerified,
      revision: hnsLease[0],
      acceptedGeneration: hnsAcceptedGeneration,
      authority: hnsAuthority,
      proof: Object.freeze({ ...hnsLease[1] }),
    }),
  });
  return {
    config: state.last,
    configurationEvidence,
    history: Object.freeze(history.map((c) => structuredClone(c))),
    origin,
    verificationSnapshot,
    eligibility: evaluateWeb2Eligibility(
      verificationSnapshot,
      capturedAt,
      maxSafeBlockAgeSeconds,
    ),
    blockNumber: through,
    blockHash: safeHash,
  };
}
