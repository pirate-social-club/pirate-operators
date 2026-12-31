import assert from "node:assert/strict";
import {
  BaseError,
  TransactionReceiptNotFoundError,
  ContractFunctionRevertedError,
  keccak256,
  parseEventLogs,
  serializeTransaction,
  toFunctionSelector,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  canonical,
  CommunityError,
  exact,
  insist,
  object,
} from "../../packages/community/common.ts";
import {
  canonicalReceiptTransaction,
  isBlockHash,
  isEarlyReceipt,
} from "../../packages/community/canonical-transaction.ts";
import { address } from "../../packages/community/manifest-core.ts";
import {
  directoryV3Abi,
  parseWeb2ProfileDocument,
  web2Binding,
  web2ProfileDocument,
} from "../../packages/community/web2-directory.ts";
import {
  DEFAULT_LOG_CHUNK_BLOCKS,
  scanChunkedLogs,
  type ChunkedLogScanOptions,
} from "../../packages/community/directory-log-pages.ts";
import { readWeb2Community } from "../../packages/community/web2-directory-reader.ts";
import { memoryWeb2HistoryCheckpoints } from "../../packages/community/web2-directory-checkpoint.ts";
import {
  bindWeb2RegistrationTransaction,
  observeWeb2Registration,
  prepareWeb2Registration,
} from "../../packages/community/web2-registration-chain.ts";
import {
  enrollmentDocument,
  enrollmentTypedData,
  parseEnrollment,
} from "../../packages/community/hosted-enrollment.ts";
import { verifyAccountTypedData } from "../../packages/community/account-signature-verifier.ts";
import type {
  IpfsTransport,
  PublicIpfsCache,
} from "../../packages/community/ipfs.ts";
import {
  linuxWeb2DraftFrom,
  recoverableWeb2Registration,
  type LinuxWeb2Draft,
} from "../../packages/community-setup/linux-web2-profile.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";

export const WEB2_STALE_SAFE_POLL_INTERVAL_MS = 5_000;
export const WEB2_STALE_SAFE_MAX_WAIT_MS = 600_000;
export const WEB2_STALE_SAFE_WAITING_CODE =
  "web2_waiting_network_confirmation";

export function createStaleSafeWaitingError(details: {
  waitedMs: number;
  budgetMs: number;
  lastCode?: string;
}): CommunityError {
  const error = new CommunityError(WEB2_STALE_SAFE_WAITING_CODE, 503);
  error.cause = {
    reason: "safe_block_stale" as const,
    ...details,
  };
  return error;
}

export function isStaleSafeError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    cause?: unknown;
  };
  const status =
    typeof candidate.status === "number"
      ? candidate.status
      : typeof candidate.statusCode === "number"
        ? candidate.statusCode
        : undefined;
  if (status !== 503) return false;
  if (
    candidate.code === "web2_safe_block_stale" ||
    candidate.code === WEB2_STALE_SAFE_WAITING_CODE
  )
    return true;
  const cause = candidate.cause;
  return Boolean(
    cause &&
      typeof cause === "object" &&
      (cause as { reason?: unknown }).reason === "safe_block_stale",
  );
}

/** Read again while only the age of the safe block is wrong: at most ten
 * minutes, and never past `until`. */
export async function waitForSafeBlock<T>(
  read: () => Promise<T>,
  until: number | undefined,
  checkLive: () => Promise<void>,
): Promise<T> {
  const last = Math.min(until ?? 0, Date.now() + WEB2_STALE_SAFE_MAX_WAIT_MS);
  for (;;) {
    try {
      return await read();
    } catch (error) {
      if (!isStaleSafeError(error) || Date.now() + WEB2_STALE_SAFE_POLL_INTERVAL_MS >= last) throw error;
      await new Promise((resolve) => setTimeout(resolve, WEB2_STALE_SAFE_POLL_INTERVAL_MS));
      await checkLive();
    }
  }
}

/** Host-issued admission, stored privately. Never accepted from a browser. */
export interface Web2HostAdmission {
  schema: "pirate.linux-web2-host-admission/1";
  installationId: string;
  directoryInstallationId: Hex;
  communityId: Hex;
  generation: number;
  issuedAt: number;
  expiresAt: number;
  hostFingerprint: string;
  releaseArtifactDigest: string;
  targetDigest: string;
  draftDigest: string;
  revokedPlanIds: string[];
}
export interface Web2PrivatePracticeRevisionBinding {
  /** Exact selected LearningResultsV5 contract bound into the installed release. */
  learningContract: Address;
  /** Optional exact configuration revision pinned by Dance policy (rev >= 2). */
  configurationRevision?: number;
}
export interface Web2ChainAuthority {
  client: PublicClient;
  send: IpfsTransport;
  /** Verified configuration bytes only; every chain read stays live. */
  cache?: PublicIpfsCache;
  now: () => bigint;
  maxSafeBlockAgeSeconds: bigint;
  /** Exact installed source/deployment allowlist, independent of the draft. */
  deployment: Omit<
    ReturnType<typeof web2ProfileDocument>,
    "communityId" | "communityKey" | "installationId"
  >;
  registrar: Address;
  registrarRevision: bigint;
  /** Present only for explicit opt-in private-practice releases where the
   * community has legitimately advanced to rev >= 2 binding the exact selected
   * LearningResultsV5 contract and approved current principals while preserving
   * rev 1 registration history and immutable origin/posts identity. */
  privatePracticeRevision?: Web2PrivatePracticeRevisionBinding;
  /** Only for the launcher of a site whose approval 4 is not signed yet. The
   * directory may already have it. The site then starts without activities. */
  unsignedActivation?: boolean;
  /** Optional chunking/retry bounds for cold-boot CommunityBound eth_getLogs scans. */
  logScan?: ChunkedLogScanOptions;
  /** Only first-install interactions opt into canonical inclusion. */
  initialSetup?: boolean;
  /** Only for the first, signed revision-two setup transition. Registration
   * and grant verification remain independently anchored to their own view. */
  activationTransaction?: Hex;
  /** The retained receipt was recorded on inclusion, so the network may have
   * moved the same transaction since. A receipt recorded at safe never sets
   * this. See registrationRecordedOnInclusion. */
  registrationMayMove?: boolean;
}
// Only a safe read may produce a safeBlock. Already signed installations
// retain their original fields. New setup records explicitly name inclusion.
type InstallationAnchor =
  | { includedBlock: string; includedBlockHash: Hex }
  | { safeBlock: string; safeBlockHash: Hex };
export type Web2EnrollmentEvidence = InstallationAnchor & {
  schema: "pirate.linux-web2-enrollment-evidence/1";
  transactionHash: Hex;
  registrationBlock: string;
  registrationBlockHash: Hex;
  observedAt: string;
  configurationRevision: number;
  configurationSha256: string;
}
/** Controller-authorized pre-registration installation authority. The genuine
 * enrollment document and its controller signature live in the draft; this
 * evidence records the verification outcome at one explicit canonical block. */
export type Web2InstallationAuthorizationEvidence = InstallationAnchor & {
  schema: "pirate.linux-web2-installation-authorization/1";
  enrollmentId: Hex;
  controller: Address;
  enrollmentSha256: string;
  expiresAt: string;
  observedAt: string;
  configurationRevision: number;
  configurationSha256: string;
}
export type Web2InstallEnrollment =
  | Web2EnrollmentEvidence
  | Web2InstallationAuthorizationEvidence;
export interface Web2InstallPlan {
  schema: "pirate.linux-web2-install-plan/1";
  planId: string;
  installationId: string;
  durableScope: string;
  generation: number;
  draft: LinuxWeb2Draft;
  releaseArtifactDigest: string;
  releaseSourceDigest: string;
  /** Optional only for retained pre-attachment plans. New owner bindings require it. */
  publishingAttachmentDigest?: Hex;
  targetDigest: string;
  hostFingerprint: string;
  enrollment: Web2InstallEnrollment;
  registrationAuthority: {
    registrar: Address;
    registrarRevision: string;
    maxSafeBlockAgeSeconds: string;
  };
}

export function ownWeb2ChainAuthority(
  input: Web2ChainAuthority,
): Readonly<Web2ChainAuthority> {
  const zeroAddress = "0x0000000000000000000000000000000000000000";
  const privatePracticeRevision = input.privatePracticeRevision
    ? (() => {
        const raw = input.privatePracticeRevision as unknown as Record<
          string,
          unknown
        >;
        assert(
          !("controller" in raw) && !("publisher" in raw),
          "private_practice_principal_rotation_unsupported",
        );
        const learningContract = address(
          input.privatePracticeRevision.learningContract,
        );
        assert(
          learningContract !== zeroAddress,
          "explicit_private_practice_learning_contract_required",
        );
        const configurationRevision =
          input.privatePracticeRevision.configurationRevision;
        if (configurationRevision !== undefined) {
          assert(
            Number.isSafeInteger(configurationRevision) &&
              configurationRevision >= 2,
            "explicit_private_practice_revision_invalid",
          );
        }
        return Object.freeze({
          learningContract,
          ...(configurationRevision !== undefined
            ? { configurationRevision }
            : {}),
        });
      })()
    : undefined;
  const logScan = input.logScan
    ? Object.freeze({ ...input.logScan })
    : undefined;
  const result = {
    ...input,
    initialSetup: input.initialSetup === true,
    deployment: structuredClone(input.deployment),
    registrar: address(input.registrar),
    ...(privatePracticeRevision ? { privatePracticeRevision } : {}),
    ...(logScan ? { logScan } : {}),
  };
  assert(typeof result.now === "function" && typeof result.send === "function");
  assert(
    typeof result.maxSafeBlockAgeSeconds === "bigint" &&
      result.maxSafeBlockAgeSeconds > 0n &&
      result.maxSafeBlockAgeSeconds < 2n ** 64n,
    "explicit_install_freshness_required",
  );
  assert(
    typeof result.registrarRevision === "bigint" &&
      result.registrarRevision > 0n &&
      result.registrarRevision < 2n ** 64n,
  );
  Object.freeze(result.deployment);
  return Object.freeze(result);
}

function admittedProfile(authority: Web2ChainAuthority, draft: LinuxWeb2Draft) {
  const {
    communityId: _community,
    communityKey: _key,
    installationId: _install,
    ...deployment
  } = draft.enrollment.profile;
  insist(
    canonical(deployment) === canonical(authority.deployment),
    "unadmitted_install_deployment",
    503,
  );
  return parseWeb2ProfileDocument(draft.enrollment.profile);
}

// A launch can construct a new authority for every command. Keep only verified
// event history with its RPC client, never a decision to grant authority.
const histories = new WeakMap<
  PublicClient,
  ReturnType<typeof memoryWeb2HistoryCheckpoints>
>();
function historyFor(client: PublicClient) {
  let history = histories.get(client);
  if (!history) {
    history = memoryWeb2HistoryCheckpoints(8);
    histories.set(client, history);
  }
  return history;
}

/** An already safe original and a first activation may have different
 * confirmation clocks. An activation witness never changes the view used
 * for enrollment, grants, paid operations or the public directory. */
export async function pendingWeb2Activation(client: PublicClient, hash: Hex) {
  const [safe, receipt] = await Promise.all([
    client.getBlock({ blockTag: "safe" }),
    client.getTransactionReceipt({ hash }).catch((error) => {
      if (error instanceof TransactionReceiptNotFoundError)
        throw new CommunityError("web2_activation_transaction_pending", 503);
      throw error;
    }),
  ]);
  insist(typeof safe.number === "bigint" && safe.number >= 0n &&
    receipt.transactionHash === hash && receipt.status === "success" &&
    typeof receipt.blockNumber === "bigint" && receipt.blockNumber >= 0n,
    "web2_activation_receipt_mismatch", 503);
  if (receipt.blockNumber <= safe.number) return false;
  const original = await client.getBlock({ blockNumber: receipt.blockNumber });
  insist(original.number === receipt.blockNumber && original.hash === receipt.blockHash,
    "install_chain_reorganized", 503);
  return true;
}

/** Reads the live, closed, successful receipt for a draft's consumed
 * registration transaction so provisional `"latest"` directory reads can narrow
 * their log scan without trusting disk block fields. Returns undefined when no
 * live closed receipt can be read (including transient lookup failures so the
 * optional hint never stops an approval); throws on contradictory closed
 * receipt evidence rather than discarding it. */
export async function liveWeb2RegistrationAnchor(
  client: PublicClient,
  draft: LinuxWeb2Draft,
): Promise<{ transactionHash: Hex; blockNumber: bigint; blockHash: Hex } | undefined> {
  const op = draft.enrollment.operations.find(
    (entry) =>
      entry.kind === "registration" &&
      entry.state === "consumed" &&
      typeof entry.transactionHash === "string",
  );
  if (
    !op?.transactionHash ||
    !/^0x[0-9a-fA-F]{64}$/.test(op.transactionHash) ||
    /^0x0+$/i.test(op.transactionHash)
  ) {
    return undefined;
  }
  const expectedHash = op.transactionHash.toLowerCase() as Hex;
  let receipt: Awaited<ReturnType<PublicClient["getTransactionReceipt"]>>;
  try {
    receipt = await client.getTransactionReceipt({ hash: expectedHash });
  } catch {
    return undefined;
  }
  if (!receipt) return undefined;
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  if (isEarlyReceipt({ blockHash: receipt.blockHash, logs })) return undefined;
  insist(
    receipt.status === "success" &&
      typeof receipt.blockNumber === "bigint" &&
      receipt.blockNumber >= 0n &&
      isBlockHash(receipt.blockHash) &&
      typeof receipt.transactionHash === "string" &&
      receipt.transactionHash.toLowerCase() === expectedHash,
    "directory_registration_event_mismatch",
    503,
  );
  return {
    transactionHash: expectedHash,
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash.toLowerCase() as Hex,
  };
}

/** Activation and publication use the same verified history as the installer.
 * The reader authenticates retained events and queries the live head again. */
export function readWeb2InstallationDirectory(
  chain: Web2ChainAuthority,
  profile: ReturnType<typeof parseWeb2ProfileDocument>,
  registration?: { transactionHash: Hex; blockNumber: bigint; blockHash: Hex },
) {
  return readWeb2Community(
    chain.client,
    profile,
    chain,
    chain.send,
    chain.cache,
    chain.initialSetup ? undefined : historyFor(chain.client),
    chain.initialSetup ? "latest" : "safe",
    registration,
  );
}

/** Whether the chain now has another block at the recorded height. An unknown
 * height or an unreadable record proves nothing. */
export async function registrationBlockReplaced(client: PublicClient, witness: Record<string, unknown>) {
  if (typeof witness.blockNumber !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(witness.blockNumber) ||
      typeof witness.blockHash !== "string" || !/^0x[0-9a-f]{64}$/i.test(witness.blockHash)) return false;
  const block = await client.getBlock({ blockNumber: BigInt(witness.blockNumber) }).catch(() => null);
  return isBlockHash(block?.hash) && block?.hash !== witness.blockHash.toLowerCase();
}

/** A first plan signed after inclusion keeps that receipt unchanged for good.
 * It names the transaction. It does not pin a settled block. */
export function registrationRecordedOnInclusion(plan: Web2InstallPlan | null | undefined) {
  return plan?.generation === 1 && "includedBlock" in plan.enrollment &&
    plan.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1";
}

/** Reconstruct the genuine signed chain transaction using its signature fields.
 * This reuses the owning registration authenticator, not the JSON status receipt. */
export async function authenticateWeb2Enrollment(
  input: Web2ChainAuthority,
  value: unknown,
  onRegistration?: (raw: Hex) => void,
): Promise<Web2EnrollmentEvidence> {
  const authority = ownWeb2ChainAuthority(input);
  return (await verifyEnrollment(authority, value, "installation", onRegistration)).evidence;
}

export interface Web2CollectorSafeView {
  readonly safe: Extract<Web2EnrollmentEvidence, { safeBlock: string }>;
  readonly configuration: LinuxWeb2Draft["configuration"];
  readonly transaction: Hex;
  readonly safeBlockTimestamp: bigint;
  /** Last eligible Unix second under chain freshness alone. */
  readonly validThrough: bigint;
}

/** Host-only chain facts. The holder must independently verify the signed
 * activation and selection and guard their lifetime under the same lease. */
export async function authenticateWeb2CollectorSafeView(
  input: Web2ChainAuthority,
  value: unknown,
): Promise<Web2CollectorSafeView> {
  const authority = ownWeb2ChainAuthority(input);
  insist(
    !authority.initialSetup && !authority.registrationMayMove && !authority.unsignedActivation &&
      (authority.privatePracticeRevision
        ? Boolean(authority.activationTransaction)
        : authority.activationTransaction === undefined),
    "collector_unsettled", 503,
  );
  const { evidence, current, safe } = await verifyEnrollment(authority, value, "collector");
  const { transactionHash } = current.configurationEvidence.log;
  const { blockTimestamp } = current.verificationSnapshot;
  insist(
    "safeBlock" in evidence &&
      (current.config.configurationRevision === 1
        ? transactionHash === evidence.transactionHash
        : current.config.configurationRevision === 2 &&
          transactionHash === authority.activationTransaction &&
          transactionHash !== evidence.transactionHash),
    "collector_unsettled", 503,
  );
  insist(safe.number === current.blockNumber && safe.timestamp === blockTimestamp,
    "install_chain_reorganized", 503);
  return {
    safe: evidence,
    configuration: current.config,
    transaction: transactionHash,
    safeBlockTimestamp: blockTimestamp,
    validThrough: blockTimestamp + authority.maxSafeBlockAgeSeconds,
  };
}

async function verifyEnrollment(
  authority: Readonly<Web2ChainAuthority>,
  value: unknown,
  mode: "installation" | "collector",
  onRegistration?: (raw: Hex) => void,
) {
  const draft = linuxWeb2DraftFrom(value);
  const p = admittedProfile(authority, draft);
  const original = draft.enrollment.operations.find(
    (op) => op.kind === "registration",
  );
  insist(
    original &&
      original.state === "consumed" &&
      original.transactionHash &&
      original.receipt !== null,
    "registration_not_confirmed",
  );
  const expectedHash = original.transactionHash;
  let receipt: Awaited<
    ReturnType<typeof authority.client.getTransactionReceipt>
  >;
  let receiptHead: Awaited<ReturnType<typeof authority.client.getBlock>>;
  try {
    [receipt, receiptHead] = await Promise.all([
      authority.client.getTransactionReceipt({ hash: expectedHash }),
      authority.client.getBlock({ blockTag: authority.initialSetup ? "latest" : "safe" }),
    ]);
  } catch {
    throw new CommunityError("original_install_transaction_unavailable", 503);
  }
  insist(
    typeof receiptHead.number === "bigint" &&
      receiptHead.number >= 0n &&
      typeof receipt.blockNumber === "bigint" &&
      receipt.blockNumber <= receiptHead.number,
    "original_install_registration_not_safe",
    503,
  );
  // Recovery obtains these pins from the same canonical event and receipt
  // as the transaction. A public locator or a marker cannot stand in for them.
  const witness = object(original.receipt);
  const unmoved = witness.blockHash === receipt.blockHash &&
    witness.blockNumber === String(receipt.blockNumber) &&
    (!Object.hasOwn(witness, "transactionIndex") || witness.transactionIndex === receipt.transactionIndex);
  // Before safe, and for evidence recorded then, only the block may differ,
  // and only once the recorded block is gone. Everything below still has to
  // authenticate this exact signed transaction in its present block.
  insist(
    witness.transactionHash === expectedHash &&
      (unmoved || ((authority.initialSetup || authority.registrationMayMove) &&
        await registrationBlockReplaced(authority.client, witness))),
    "install_chain_reorganized",
    503,
  );
  let tx: Awaited<
    ReturnType<typeof canonicalReceiptTransaction>
  >["transaction"];
  try {
    ({ transaction: tx } = await canonicalReceiptTransaction(authority.client, {
      hash: expectedHash,
      receipt,
      head: receiptHead.number,
    }));
  } catch {
    throw new CommunityError("original_install_transaction_unavailable", 503);
  }
  insist(
    tx.type === "eip1559" &&
      tx.hash === expectedHash &&
      tx.to !== null &&
      tx.blockHash !== null,
    "original_install_transaction_unavailable",
    503,
  );
  const raw = serializeTransaction(
    {
      type: "eip1559",
      chainId: tx.chainId,
      nonce: tx.nonce,
      gas: tx.gas,
      maxFeePerGas: tx.maxFeePerGas,
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
      to: tx.to,
      value: tx.value,
      data: tx.input,
      accessList: tx.accessList,
    },
    { r: tx.r, s: tx.s, v: tx.v },
  );
  insist(
    keccak256(raw) === expectedHash,
    "original_install_transaction_mismatch",
    503,
  );
  const plan = prepareWeb2Registration(
    p,
    draft.configuration,
    draft.enrollment.configurationUri,
    authority.registrar,
    authority.registrarRevision,
  );
  const operation = await bindWeb2RegistrationTransaction(plan, raw, {
    nonce: tx.nonce,
    gas: tx.gas,
    maxFeePerGas: tx.maxFeePerGas,
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
  });
  const observed = await observeWeb2Registration(authority.client, operation, authority.initialSetup ? "latest" : "safe");
  insist(
    observed.status === "consumed",
    "original_install_registration_not_safe",
    503,
  );
  insist(
    observed.receipt.transactionHash === receipt.transactionHash &&
      observed.receipt.blockNumber === receipt.blockNumber &&
      observed.receipt.blockHash === receipt.blockHash &&
      observed.receipt.transactionIndex === receipt.transactionIndex,
    "install_chain_reorganized",
    503,
  );
  // V3 emits revision one in the verified registration transaction. Use it
  // to start the normal history reader, which rechecks the checkpoint block,
  // all receipts, the overlapping log range and the current configuration.
  const activation = authority.activationTransaction;
  // Asked in the first setup too: a replaced block then says pending, which a
  // start waits for, and not that another transaction is there.
  const activationPending = Boolean(activation &&
    await pendingWeb2Activation(authority.client, activation));
  const included = authority.initialSetup || activationPending;
  if (mode === "collector") insist(!included, "collector_unsettled", 503);
  const history = included ? undefined : historyFor(authority.client);
  const { blockNumber, blockHash } = observed.receipt;
  if (history && !history.load(p)) {
    const published = parseEventLogs({
      abi: directoryV3Abi,
      eventName: "ConfigurationPublished",
      logs: observed.receipt.logs,
      strict: true,
    }).filter(
      (log) =>
        log.address.toLowerCase() === p.directory &&
        log.args.communityId === p.communityId &&
        log.args.revision === 1n &&
        log.blockNumber === blockNumber &&
        log.blockHash === blockHash &&
        log.transactionHash === expectedHash &&
        log.removed !== true,
    );
    insist(published.length === 1, "directory_registration_event_missing", 503);
    const { args, logIndex } = published[0]!;
    history.save(p, {
      through: blockNumber,
      blockHash,
      logs: [
        {
          args,
          blockNumber,
          blockHash,
          transactionHash: expectedHash,
          logIndex,
        },
      ],
    });
  }
  const current = await readWeb2InstallationDirectory(
    { ...authority, initialSetup: included }, p,
    included ? { blockNumber, blockHash, transactionHash: expectedHash } : undefined,
  );
  if (activation) {
    const active = current.configurationEvidence.log;
    insist(authority.privatePracticeRevision && current.history.length === 2 &&
      active.transactionHash === activation && active.args.revision === 2n &&
      canonical(current.config) === canonical({ ...draft.configuration,
        configurationRevision: 2, learningRecords: authority.privatePracticeRevision.learningContract }),
      "web2_activation_transaction_mismatch", 503);
  }
  const first = history?.load(p)?.logs[0];
  if (
    current.blockNumber < blockNumber ||
    (history && (first?.blockNumber !== blockNumber ||
      first.blockHash !== blockHash || first.transactionHash !== expectedHash))
  ) {
    history?.discard(p);
    throw new CommunityError("directory_registration_event_mismatch", 503);
  }
  // An unlisted community is installable. Unavailable evidence is not authority.
  if (current.eligibility.status !== "available") {
    const error = new CommunityError("install_directory_unavailable", 503);
    if (current.eligibility.reason === "safe_block_stale") {
      error.cause = current.eligibility;
    }
    throw error;
  }
  const c = current.config;
  const rev1 = current.history[0];
  const zeroAddress = "0x0000000000000000000000000000000000000000";
  const ppRev = authority.privatePracticeRevision;
  // Approval 4 changes only the learning contract. Anything else stays refused.
  const plain = authority.unsignedActivation && rev1 && current.history.length === 2 &&
    canonical(c) === canonical({ ...rev1, configurationRevision: 2, learningRecords: c.learningRecords })
    ? rev1 : c;
  const validCurrent = ppRev
    ? Boolean(
        rev1 &&
          canonical(rev1) === canonical(draft.configuration) &&
          rev1.configurationRevision === 1 &&
          rev1.learningRecords === zeroAddress &&
          c.configurationRevision >= 2 &&
          (ppRev.configurationRevision === undefined ||
            c.configurationRevision === ppRev.configurationRevision) &&
          c.communityId === draft.configuration.communityId &&
          c.controller === draft.configuration.controller &&
          c.publisher === draft.configuration.publisher &&
          c.operatorPayments === draft.configuration.operatorPayments &&
          c.app.origin === draft.origin &&
          c.postsContract === draft.configuration.postsContract &&
          c.learningRecords.toLowerCase() ===
            ppRev.learningContract.toLowerCase(),
      )
    : canonical(plain) === canonical(draft.configuration) &&
      plain.configurationRevision === draft.configuration.configurationRevision &&
      plain.controller === draft.configuration.controller &&
      plain.publisher === draft.configuration.publisher &&
      plain.app.origin === draft.origin &&
      plain.postsContract === draft.configuration.postsContract &&
      plain.learningRecords === zeroAddress;
  insist(validCurrent, "install_current_authority_changed", 409);
  const code = await authority.client.getCode({
    address: draft.deployment.posts.address,
    blockNumber: current.blockNumber,
  });
  insist(
    code &&
      keccak256(code) === draft.deployment.posts.runtimeCodeHash &&
      current.blockNumber >= BigInt(draft.deployment.posts.deploymentBlock),
    "install_posts_source_changed",
    503,
  );
  const [registration, safe] = await Promise.all([
    authority.client.getBlock({ blockNumber: observed.receipt.blockNumber }),
    authority.client.getBlock({ blockNumber: current.blockNumber }),
  ]);
  insist(
    registration.hash === observed.receipt.blockHash &&
      safe.hash === current.blockHash,
    "install_chain_reorganized",
    503,
  );
  const now = authority.now();
  if (now < current.verificationSnapshot.capturedAt || now < safe.timestamp) {
    throw new CommunityError("install_authority_expired_during_read", 503);
  }
  if (now - safe.timestamp > authority.maxSafeBlockAgeSeconds) {
    const error = new CommunityError(
      "install_authority_expired_during_read",
      503,
    );
    error.cause = {
      reason: "safe_block_stale",
      evaluatedAt: now,
      safeBlockAgeSeconds: now - safe.timestamp,
    };
    throw error;
  }
  onRegistration?.(raw);
  const evidence: Web2EnrollmentEvidence = {
    schema: "pirate.linux-web2-enrollment-evidence/1",
    transactionHash: expectedHash,
    registrationBlock: String(observed.receipt.blockNumber),
    registrationBlockHash: observed.receipt.blockHash,
    ...(!included
      ? { safeBlock: String(current.blockNumber), safeBlockHash: current.blockHash }
      : { includedBlock: String(current.blockNumber), includedBlockHash: current.blockHash }),
    observedAt: String(now),
    configurationRevision: c.configurationRevision,
    configurationSha256: canonicalDigest(c),
  };
  return { evidence, current, safe };
}

async function installBlock(
  authority: Web2ChainAuthority,
  profile: ReturnType<typeof parseWeb2ProfileDocument>,
) {
  insist(
    (await authority.client.getChainId()) === profile.chainId,
    "wrong_application_chain",
    503,
  );
  const block = await authority.client.getBlock({ blockTag: authority.initialSetup ? "latest" : "safe" });
  const now = authority.now();
  insist(
    block.number !== null &&
      block.number >= profile.deploymentBlock &&
      block.hash !== null &&
      block.timestamp <= now,
    "install_safe_view_unavailable",
    503,
  );
  if (now - block.timestamp > authority.maxSafeBlockAgeSeconds) {
    const error = new CommunityError("install_safe_view_unavailable", 503);
    error.cause = {
      reason: "safe_block_stale",
      evaluatedAt: now,
      safeBlockAgeSeconds: now - block.timestamp,
    };
    throw error;
  }
  return block;
}

/** Pre-registration installation authority: the controller's genuine signature
 * over the exact enrollment the operator approved. The enrollment commits to
 * the same registration plan the draft carries, so installing before the
 * receipt exists never changes what registration will later bind on-chain.
 * This never replaces chain evidence; once registration is consumed the
 * original transaction path in authenticateWeb2Enrollment remains authoritative. */
export async function authenticateWeb2InstallationAuthorization(
  input: Web2ChainAuthority,
  value: unknown,
  /** When this host accepted the approval, in seconds. Omit before then. */
  acceptedAt?: bigint,
): Promise<Web2InstallationAuthorizationEvidence> {
  const authority = ownWeb2ChainAuthority(input),
    draft = linuxWeb2DraftFrom(value);
  insist(draft.authorization !== undefined, "registration_not_confirmed");
  const profile = admittedProfile(authority, draft);
  return authorizeAt(
    authority,
    draft,
    await installBlock(authority, profile),
    acceptedAt,
  );
}

async function authorizeAt(
  authority: Web2ChainAuthority,
  draft: LinuxWeb2Draft,
  block: Awaited<ReturnType<typeof installBlock>>,
  acceptedAt?: bigint,
): Promise<Web2InstallationAuthorizationEvidence> {
  insist(draft.authorization !== undefined, "registration_not_confirmed");
  const enrollment = parseEnrollment(draft.authorization.enrollment);
  const p = parseWeb2ProfileDocument(draft.enrollment.profile);
  const plan = prepareWeb2Registration(
    p,
    draft.configuration,
    draft.enrollment.configurationUri,
    authority.registrar,
    authority.registrarRevision,
  );
  insist(
    enrollment.id === draft.enrollment.enrollmentId &&
      enrollment.plan.commitment === plan.commitment &&
      enrollment.plan.registrar === authority.registrar &&
      enrollment.plan.registrarRevision === authority.registrarRevision &&
      canonical(enrollment.plan.config) === canonical(draft.configuration) &&
      enrollment.plan.uri === draft.enrollment.configurationUri,
    "install_enrollment_authorization_changed",
    409,
  );
  const controller = address(draft.configuration.controller);
  insist(
    enrollment.plan.config.controller === controller,
    "install_enrollment_authorization_changed",
    409,
  );
  const now = authority.now();
  insist(block.timestamp <= now, "install_safe_view_unavailable", 503);
  if (now - block.timestamp > authority.maxSafeBlockAgeSeconds) {
    const error = new CommunityError("install_safe_view_unavailable", 503);
    error.cause = {
      reason: "safe_block_stale",
      evaluatedAt: now,
      safeBlockAgeSeconds: now - block.timestamp,
    };
    throw error;
  }
  insist(
    BigInt(enrollment.expiresAt) >
      (acceptedAt !== undefined && acceptedAt < now ? acceptedAt : now),
    "install_enrollment_authorization_expired",
    503,
  );
  const code = await authority.client.getCode({
    address: draft.deployment.posts.address,
    blockNumber: block.number,
  });
  insist(
    code &&
      keccak256(code) === draft.deployment.posts.runtimeCodeHash &&
      block.number >= BigInt(draft.deployment.posts.deploymentBlock),
    "install_posts_source_changed",
    503,
  );
  const valid = await verifyAccountTypedData(authority.client, {
    data: enrollmentTypedData(enrollment),
    address: controller,
    signature: draft.authorization.controllerSignature,
    blockNumber: block.number,
  });
  insist(
    (await authority.client.getBlock({ blockNumber: block.number })).hash ===
      block.hash,
    "install_chain_reorganized",
    503,
  );
  insist(valid, "controller_proof_invalid", 403);
  return {
    schema: "pirate.linux-web2-installation-authorization/1",
    enrollmentId: enrollment.id,
    controller,
    enrollmentSha256: canonicalDigest(enrollmentDocument(enrollment)),
    expiresAt: String(enrollment.expiresAt),
    ...(!authority.initialSetup
      ? { safeBlock: String(block.number), safeBlockHash: block.hash }
      : { includedBlock: String(block.number), includedBlockHash: block.hash }),
    observedAt: String(now),
    configurationRevision: draft.configuration.configurationRevision,
    configurationSha256: canonicalDigest(draft.configuration),
  };
}

/** Scan CommunityBound logs across [profile.deploymentBlock, safeBlockNumber]
 * in bounded chunks with per-chunk retry and adaptive narrowing, preserving the
 * canonical safe-block upper bound and unique-binding invariant. */
export async function readCommunityBoundLogs(
  client: PublicClient,
  profile: Pick<
    ReturnType<typeof parseWeb2ProfileDocument>,
    "directory" | "communityId" | "deploymentBlock"
  >,
  safeBlockNumber: bigint,
  options?: ChunkedLogScanOptions,
) {
  insist(
    safeBlockNumber >= profile.deploymentBlock,
    "install_safe_view_unavailable",
    503,
  );
  const event = directoryV3Abi.find(
    (row) => row.type === "event" && row.name === "CommunityBound",
  );
  assert(event, "directory_binding_event_unavailable");
  const logs = await scanChunkedLogs(
    profile.deploymentBlock,
    safeBlockNumber,
    (fromBlock, toBlock) =>
      client.getLogs({
        address: profile.directory,
        event,
        args: { communityId: profile.communityId },
        fromBlock,
        toBlock,
        strict: true,
      }),
    {
      chunkBlocks: DEFAULT_LOG_CHUNK_BLOCKS,
      ...options,
      stopAfter: 1,
    },
  );
  for (const log of logs) {
    insist(log.removed !== true, "removed_install_registration_event", 503);
  }
  insist(logs.length <= 1, "ambiguous_install_registration", 503);
  return logs;
}

// V3 creates the binding and revision one atomically and never deletes them.
// A failed lookup, a missing log or an empty return is not evidence of absence.
async function bindingPresent(
  client: PublicClient,
  profile: ReturnType<typeof parseWeb2ProfileDocument>,
  blockNumber: bigint,
) {
  const code = await client.getCode({
    address: profile.directory,
    blockNumber,
  });
  insist(
    code && keccak256(code) === profile.directoryCodeHash,
    "directory_code_changed",
    503,
  );
  try {
    const binding = await client.readContract({
      address: profile.directory,
      abi: directoryV3Abi,
      functionName: "getBinding",
      args: [profile.communityId],
      blockNumber,
    });
    insist(
      canonical(binding) === canonical(web2Binding(profile)),
      "directory_binding_changed",
      503,
    );
    return true;
  } catch (error) {
    const revert =
      error instanceof BaseError
        ? error.walk((cause) => cause instanceof ContractFunctionRevertedError)
        : undefined;
    if (
      revert instanceof ContractFunctionRevertedError &&
      revert.data?.errorName === "UnknownCommunity" &&
      revert.raw === toFunctionSelector("UnknownCommunity()")
    )
      return false;
    throw error;
  }
}

// Search newest first on a cold process. There can be only one registration
// for this binding in the pinned V3 runtime. The event is only a transaction
// locator. The receipt and full configuration history still have to verify.
async function locateRegistration(
  authority: Web2ChainAuthority,
  profile: ReturnType<typeof parseWeb2ProfileDocument>,
  through: bigint,
) {
  const width = authority.logScan?.chunkBlocks ?? DEFAULT_LOG_CHUNK_BLOCKS;
  insist(width >= 1n, "invalid_log_chunk_size", 500);
  for (let end = through; end >= profile.deploymentBlock; end -= width) {
    const start = end - width + 1n;
    const [event] = await readCommunityBoundLogs(
      authority.client,
      {
        ...profile,
        deploymentBlock:
          start > profile.deploymentBlock ? start : profile.deploymentBlock,
      },
      end,
      authority.logScan,
    );
    if (event) {
      insist(event.transactionHash, "install_registration_event_missing", 503);
      return event;
    }
  }
  throw new CommunityError("install_registration_event_missing", 503);
}

/** Select the authority evidence appropriate to this exact draft. A consumed
 * registration keeps the stronger chain-transaction path; before that receipt
 * exists the controller-signed enrollment is the only admitted authority. */
export async function authenticateWeb2InstallEnrollment(
  input: Web2ChainAuthority,
  value: unknown,
  onRegistration?: (raw: Hex) => void,
  acceptedAt?: bigint,
): Promise<Web2InstallEnrollment> {
  const draft = linuxWeb2DraftFrom(value);
  const original = draft.enrollment.operations.find(
    (op) => op.kind === "registration",
  );
  if (original?.state === "consumed")
    return authenticateWeb2Enrollment(input, draft, onRegistration);
  // A Wizard can stop before the authenticated original acquires its
  // registration receipt. Only a missing receipt permits private recovery.
  // Reconstruct the pins from the binding event and authenticate the full
  // original against the selected head without rewriting the signed plan.
  insist(recoverableWeb2Registration(draft), "registration_not_confirmed");
  const authority = ownWeb2ChainAuthority(input),
    profile = admittedProfile(authority, draft),
    head = await installBlock(authority, profile);
  if (!(await bindingPresent(authority.client, profile, head.number)))
    return authorizeAt(authority, draft, head, acceptedAt);
  const history = authority.initialSetup ? undefined : historyFor(authority.client);
  const hint = history?.load(profile)?.logs[0];
  const locator = hint ?? await locateRegistration(authority, profile, head.number);
  const { transactionHash, blockNumber, blockHash } = locator;
  insist(transactionHash && blockHash && blockNumber !== null && blockNumber <= head.number &&
    (!original?.transactionHash || original.transactionHash === transactionHash),
    "install_chain_reorganized", 503);
  insist(
    (await authority.client.getBlock({ blockNumber: head.number })).hash ===
      head.hash,
    "install_chain_reorganized",
    503,
  );
  const recovered = linuxWeb2DraftFrom({
    ...draft,
    enrollment: {
      ...draft.enrollment,
      operations: [
        ...draft.enrollment.operations.filter(
          (op) => op.kind !== "registration",
        ),
        {
          kind: "registration",
          state: "consumed",
          transactionHash,
          receipt: { transactionHash, blockHash, blockNumber: String(blockNumber) },
        },
      ],
    },
  });
  try {
    return await authenticateWeb2Enrollment(
      authority,
      recovered,
      onRegistration,
    );
  } catch (error) {
    // A stale hint cannot confer authority or trap the next recovery attempt.
    if (hint) history?.discard(profile);
    throw error;
  }
}

/** A retained inclusion is provisional only until safe covers the registration.
 * The signed plan is never changed. If its block was replaced, only its own
 * registration can continue this setup: the same transaction in its present
 * block, or this plan's exact binding. Without one, the approval is not used
 * again and the plan needs reconciliation. */
export async function pendingWeb2Setup(
  client: PublicClient,
  plan: Web2InstallPlan | null,
): Promise<boolean> {
  if (!plan) return true;
  if (plan.generation !== 1 || !("includedBlock" in plan.enrollment)) return false;
  const { enrollment } = plan;
  const height = BigInt(enrollment.includedBlock);
  const [safe, original] = await Promise.all([
    client.getBlock({ blockTag: "safe" }),
    client.getBlock({ blockNumber: height }),
  ]);
  insist(typeof safe.number === "bigint" && safe.number >= 0n && original.number === height,
    "install_chain_reorganized", 503);
  const replaced = original.hash !== enrollment.includedBlockHash;
  if (!replaced && safe.number < height) return true;
  if (enrollment.schema === "pirate.linux-web2-enrollment-evidence/1") {
    if (!replaced) return false;
    const receipt = await client.getTransactionReceipt({ hash: enrollment.transactionHash }).catch((error) => {
      if (error instanceof TransactionReceiptNotFoundError) return null;
      throw error;
    });
    insist(receipt?.transactionHash === enrollment.transactionHash && receipt.status === "success" &&
      (await client.getBlock({ blockNumber: receipt.blockNumber })).hash === receipt.blockHash,
      "install_chain_reorganized", 503);
    return safe.number < receipt.blockNumber;
  }
  // Installation-first plans record the authorization block. Registration
  // can happen much later. V3 creates the exact binding at registration
  // and never deletes it. Only its presence at safe can settle this plan.
  const profile = parseWeb2ProfileDocument(plan.draft.deployment.directoryProfile);
  async function boundAt(block: { number: bigint | null; hash: Hex | null }) {
    insist(typeof block.number === "bigint" && typeof block.hash === "string", "install_chain_reorganized", 503);
    const bound = await bindingPresent(client, profile, block.number);
    insist((await client.getBlock({ blockNumber: block.number })).hash === block.hash,
      "install_chain_reorganized", 503);
    return bound;
  }
  if (safe.number >= profile.deploymentBlock && await boundAt(safe)) return false;
  insist(!replaced || await boundAt(await client.getBlock({ blockTag: "latest" })),
    "install_chain_reorganized", 503);
  return true;
}

/** An approval has to be valid when the host signs an install plan for it.
 * The host can then finish or restart that install after the approval expires;
 * the registrar still requires a current approval before it registers. */
export function approvalAcceptedAt(plan: Web2InstallPlan): bigint | undefined {
  return plan.enrollment.schema ===
    "pirate.linux-web2-installation-authorization/1"
    ? BigInt(plan.enrollment.observedAt)
    : undefined;
}

type AdmissionInput = {
  path: string;
  trust: TrustAnchor;
  now: () => number;
  installationId: string;
  draft: LinuxWeb2Draft;
  releaseArtifactDigest: string;
  targetDigest: string;
  hostFingerprint: string;
  minimumGeneration: number;
  planId?: string;
};

export async function readWeb2HostAdmission(input: AdmissionInput): Promise<Web2HostAdmission> {
  const { now, ...fields } = input;
  const captured = structuredClone(fields);
  const record = await readPrivateJSON<SignedRecord<Web2HostAdmission>>(captured.path);
  return verifyWeb2HostAdmission({ ...captured, now }, record);
}

export function verifyWeb2HostAdmission(input: Omit<AdmissionInput, "path">, record: SignedRecord<Web2HostAdmission>) {
  const { now, ...captured } = input;
  const body = verifyRecord(record, captured.trust),
    row = object(body);
  exact(row, [
    "schema",
    "installationId",
    "directoryInstallationId",
    "communityId",
    "generation",
    "issuedAt",
    "expiresAt",
    "hostFingerprint",
    "releaseArtifactDigest",
    "targetDigest",
    "draftDigest",
    "revokedPlanIds",
  ]);
  assert(
    body.schema === "pirate.linux-web2-host-admission/1" &&
      body.installationId === captured.installationId &&
      body.directoryInstallationId ===
        captured.draft.enrollment.installationId &&
      body.communityId === captured.draft.enrollment.communityId &&
      body.draftDigest === canonicalDigest(captured.draft) &&
      body.releaseArtifactDigest === captured.releaseArtifactDigest &&
      body.targetDigest === captured.targetDigest &&
      body.hostFingerprint === captured.hostFingerprint,
    "web2_host_admission_binding_changed",
  );
  const checkedAt = now();
  assert(
    Number.isSafeInteger(checkedAt) &&
      Number.isSafeInteger(body.generation) &&
      body.generation >= captured.minimumGeneration &&
      body.generation > 0 &&
      Number.isSafeInteger(body.issuedAt) &&
      Number.isSafeInteger(body.expiresAt) &&
      body.issuedAt <= checkedAt &&
      checkedAt < body.expiresAt,
    "web2_host_admission_expired",
  );
  assert(
    Array.isArray(body.revokedPlanIds) &&
      body.revokedPlanIds.every((x) => typeof x === "string") &&
      (!captured.planId || !body.revokedPlanIds.includes(captured.planId)),
    "web2_install_plan_revoked",
  );
  return structuredClone(body);
}
