import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeEventLog,
  encodeFunctionData,
  keccak256,
  TransactionReceiptNotFoundError,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import {
  CanonicalTransactionError,
  canonicalReceiptTransaction,
  isBlockHash,
  isEarlyReceipt,
} from "../../../packages/community/canonical-transaction.ts";
import {
  bytes32,
  canonical,
  CommunityError,
  exact,
  hashJson,
  hashText,
  insist,
  object,
} from "../../../packages/community/common.ts";
import { address, ipfsUri } from "../../../packages/community/manifest-core.ts";
import { preparePin } from "../../../packages/community/ipfs.ts";
import { validateWeb2Configuration } from "../../../packages/community/web2-config-manifest.ts";
import {
  directoryV3Abi,
  parseWeb2ProfileDocument,
} from "../../../packages/community/web2-directory.ts";
import { readWeb2Community } from "../../../packages/community/web2-directory-reader.ts";
import {
  MAX_OWNER_CONTEXT_EXPIRES_AT_SECONDS,
  TEN_YEAR_OWNER_WINDOW_SECONDS,
} from "../../../packages/community/web2-private-practice-activation.ts";
import type { LinuxWeb2Draft } from "../../../packages/community-setup/linux-web2-profile.ts";
import { danceVerdictsAbi } from "../../../packages/dance-chain/v2/abi.ts";
import {
  danceCommand,
  danceSourceHash,
} from "../../../packages/dance-chain/v2/wire.ts";
import { danceOperation } from "../../../packages/dance-chain/v2/wire-shapes.ts";
import { learningResultsV5Abi } from "../../../packages/protocol/generated/learning-results-v5.ts";
import type { Web2ActivationBatchData } from "../../../deploy/linux/web2-operator-inputs.ts";
import {
  liveWeb2RegistrationAnchor,
  ownWeb2ChainAuthority,
  registrationBlockReplaced,
  type Web2ChainAuthority,
} from "../../../deploy/linux/web2-profile-authority.ts";
import {
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "../../../deploy/linux/web2-private-practice-release.ts";
import { checkedCommunityActivationBatch } from "../src/web2-moss-window.ts";
import { resendActivationTransaction, retainActivationTransaction } from "./web2-activation-transaction.ts";

/** How long one request waits for the read to catch up with its own receipt. */
const INCLUDED_READ_WAIT_MS = 5_000;

/** Why a read of the community cannot be used now. A clock that stays behind
 * the chain never clears by waiting, so it has its own name. */
export function unusableRead(eligibility: { readonly reason?: string }, otherwise: string) {
  const error = new CommunityError(
    eligibility.reason === "safe_block_stale" ? "web2_safe_block_stale"
      : eligibility.reason === "query_clock_behind_snapshot" ? "web2_server_clock_behind"
      : otherwise,
    503,
  );
  error.cause = eligibility;
  return error;
}

export interface Web2ActivationSidecar {
  schema: "pirate.web2-activation-sidecar/1";
  communityId: Hex;
  configurationRevision: number;
  configurationUri: string;
  configurationSha256: Hex;
  learningRecords: Address;
  danceVerdicts: Address;
  validFromSeconds: number;
  expiresAtSeconds: number;
  commandId: Hex;
  commandHash: Hex;
  batch: Web2ActivationBatchData;
  requestDigest: Hex;
  transactionHash: Hex | null;
  confirmedOnChain: boolean;
  activationPending: boolean;
  live: boolean;
  restartElapsedMs: number | null;
}

export interface Web2ActivationView {
  required: true;
  prepared: boolean;
  requestDigest: Hex | null;
  batch: Web2ActivationBatchData | null;
  transactionHash: Hex | null;
  confirmedOnChain: boolean;
  pending: boolean;
  waitingForSafeBlock: boolean;
  live: boolean;
  expiresAtSeconds: number | null;
  restartElapsedMs: number | null;
}

export interface Web2ActivationHostPort {
  template: Web2PrivatePracticePolicySelection;
  chain: Web2ChainAuthority;
  /** Only the original setup or the same still-confirming transaction. */
  firstActivation?(transactionHash?: Hex): Promise<boolean>;
  /** Whether the host already keeps a signed activation record. It names one
   * transaction for good, so only without one can a failed approval be repeated. */
  activationRecorded?(): Promise<boolean>;
  /** Whether setup recorded the registration before its block was safe. */
  registrationMayMove?(): Promise<boolean>;
  /** Signs and atomically persists web2-private-practice-activation.json and
   * returns its canonical digest. */
  activate(
    input: {
      configurationRevision: number;
      configurationUri: string;
      configurationSha256: Hex;
      activationTransactionHash: Hex;
      danceOwnerContextExpiresAtSeconds: number;
    },
    draft: LinuxWeb2Draft,
  ): Promise<string>;
}

const MAX_SIDECAR_BYTES = 256 * 1024;

function isNonZeroHex32(value: unknown): value is Hex {
  return (
    typeof value === "string" &&
    /^0x[0-9a-fA-F]{64}$/.test(value) &&
    !/^0x0+$/i.test(value)
  );
}

function walletResource(wallet: Address): Hex {
  return ("0x" + "0".repeat(24) + address(wallet).slice(2)) as Hex;
}

type TransactionReceiptLike = Awaited<
  ReturnType<Web2ChainAuthority["client"]["getTransactionReceipt"]>
>;

function verifyDirectoryReceiptEvents(
  receipt: TransactionReceiptLike,
  expected: {
    directory: Address;
    communityId: Hex;
    revision: bigint;
    controller: Address;
    publisher: Address;
    operatorPayments: Address;
    learningRecords: Address;
    sha256Digest: Hex;
    uri: string;
    originSha256: Hex;
  },
) {
  let configMatches = 0;
  let originMatches = 0;
  for (const event of receipt.logs) {
    if (event.address.toLowerCase() !== expected.directory.toLowerCase()) {
      continue;
    }
    let decoded;
    try {
      decoded = decodeEventLog({
        abi: directoryV3Abi,
        data: event.data,
        topics: event.topics,
        strict: true,
      });
    } catch {
      continue;
    }
    if (
      decoded.eventName === "ConfigurationPublished" &&
      decoded.args.communityId.toLowerCase() ===
        expected.communityId.toLowerCase()
    ) {
      insist(
        event.removed !== true &&
          event.blockNumber === receipt.blockNumber &&
          event.blockHash !== null &&
          event.transactionHash !== null &&
          event.blockHash.toLowerCase() === receipt.blockHash.toLowerCase() &&
          event.transactionHash.toLowerCase() ===
            receipt.transactionHash.toLowerCase() &&
          decoded.args.revision === expected.revision &&
          decoded.args.controller.toLowerCase() ===
            expected.controller.toLowerCase() &&
          decoded.args.publisher.toLowerCase() ===
            expected.publisher.toLowerCase() &&
          decoded.args.operatorPayments.toLowerCase() ===
            expected.operatorPayments.toLowerCase() &&
          decoded.args.learningRecords.toLowerCase() ===
            expected.learningRecords.toLowerCase() &&
          decoded.args.sha256Digest.toLowerCase() ===
            expected.sha256Digest.toLowerCase() &&
          decoded.args.uri === expected.uri,
        "web2_activation_configuration_mismatch",
        409,
      );
      configMatches++;
      continue;
    }
    if (
      decoded.eventName === "OriginConfigured" &&
      decoded.args.communityId.toLowerCase() ===
        expected.communityId.toLowerCase()
    ) {
      insist(
        event.removed !== true &&
          event.blockNumber === receipt.blockNumber &&
          event.blockHash !== null &&
          event.transactionHash !== null &&
          event.blockHash.toLowerCase() === receipt.blockHash.toLowerCase() &&
          event.transactionHash.toLowerCase() ===
            receipt.transactionHash.toLowerCase() &&
          decoded.args.configurationRevision === expected.revision &&
          decoded.args.origin.sha256Digest.toLowerCase() ===
            expected.originSha256.toLowerCase(),
        "web2_activation_configuration_mismatch",
        409,
      );
      originMatches++;
    }
  }
  insist(
    configMatches === 1 && originMatches === 1,
    "web2_activation_configuration_mismatch",
    409,
  );
}

function verifyDanceReceiptEvent(
  receipt: TransactionReceiptLike,
  expected: {
    danceVerdicts: Address;
    caller: Address;
    commandId: Hex;
    commandHash: Hex;
    resourceId: Hex;
  },
): { committedAtSeconds: bigint } {
  let committedAtSeconds: bigint | null = null;
  let matches = 0;
  for (const event of receipt.logs) {
    if (event.address.toLowerCase() !== expected.danceVerdicts.toLowerCase()) {
      continue;
    }
    let decoded;
    try {
      decoded = decodeEventLog({
        abi: danceVerdictsAbi,
        data: event.data,
        topics: event.topics,
        strict: true,
      });
    } catch {
      continue;
    }
    if (decoded.eventName !== "CommandAppliedV2") continue;
    insist(
      event.removed !== true &&
        event.blockNumber === receipt.blockNumber &&
        event.blockHash !== null &&
        event.transactionHash !== null &&
        event.blockHash.toLowerCase() === receipt.blockHash.toLowerCase() &&
        event.transactionHash.toLowerCase() ===
          receipt.transactionHash.toLowerCase() &&
        decoded.args.caller.toLowerCase() === expected.caller.toLowerCase() &&
        decoded.args.commandId.toLowerCase() ===
          expected.commandId.toLowerCase() &&
        Number(decoded.args.operation) === danceOperation.configureOwner &&
        decoded.args.commandHash.toLowerCase() ===
          expected.commandHash.toLowerCase() &&
        decoded.args.resourceId.toLowerCase() ===
          expected.resourceId.toLowerCase() &&
        decoded.args.resourceEpoch === 1n &&
        decoded.args.committedAtSeconds > 0n,
      "web2_activation_onchain_effect_incomplete",
      409,
    );
    committedAtSeconds = decoded.args.committedAtSeconds;
    matches++;
  }
  insist(
    matches === 1 && committedAtSeconds !== null,
    "web2_activation_onchain_effect_incomplete",
    409,
  );
  return { committedAtSeconds };
}

export async function createWeb2ActivationJournal(directory: string) {
  const path = join(directory, "web2-activation-sidecar.json");
  let current: Web2ActivationSidecar | null = null;
  try {
    const meta = await lstat(path);
    insist(
      meta.isFile() &&
        !meta.isSymbolicLink() &&
        meta.nlink === 1 &&
        meta.uid === process.getuid!() &&
        !(meta.mode & 0o077) &&
        meta.size <= MAX_SIDECAR_BYTES,
      "web2_activation_sidecar_unreadable",
      503,
    );
    const parsed = object(JSON.parse(await readFile(path, "utf8")));
    exact(parsed, [
      "schema",
      "communityId",
      "configurationRevision",
      "configurationUri",
      "configurationSha256",
      "learningRecords",
      "danceVerdicts",
      "validFromSeconds",
      "expiresAtSeconds",
      "commandId",
      "commandHash",
      "batch",
      "requestDigest",
      "transactionHash",
      "confirmedOnChain",
      "activationPending",
      "live",
      "restartElapsedMs",
    ]);
    insist(
      parsed.schema === "pirate.web2-activation-sidecar/1" &&
        typeof parsed.configurationRevision === "number" &&
        parsed.configurationRevision === 2 &&
        typeof parsed.validFromSeconds === "number" &&
        Number.isSafeInteger(parsed.validFromSeconds) &&
        parsed.validFromSeconds > 0 &&
        typeof parsed.expiresAtSeconds === "number" &&
        Number.isSafeInteger(parsed.expiresAtSeconds) &&
        parsed.expiresAtSeconds > parsed.validFromSeconds &&
        parsed.expiresAtSeconds <= MAX_OWNER_CONTEXT_EXPIRES_AT_SECONDS &&
        typeof parsed.confirmedOnChain === "boolean" &&
        typeof parsed.activationPending === "boolean" &&
        typeof parsed.live === "boolean" &&
        (parsed.restartElapsedMs === null ||
          (typeof parsed.restartElapsedMs === "number" &&
            Number.isSafeInteger(parsed.restartElapsedMs) &&
            parsed.restartElapsedMs >= 0)),
      "web2_activation_sidecar_changed",
      503,
    );
    bytes32(parsed.communityId);
    ipfsUri(parsed.configurationUri);
    bytes32(parsed.configurationSha256);
    address(parsed.learningRecords);
    address(parsed.danceVerdicts);
    bytes32(parsed.commandId);
    bytes32(parsed.commandHash);
    bytes32(parsed.requestDigest);
    if (parsed.transactionHash !== null) bytes32(parsed.transactionHash);
    insist(
      hashJson(parsed.batch) === parsed.requestDigest,
      "web2_activation_sidecar_changed",
      503,
    );
    current = parsed as unknown as Web2ActivationSidecar;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      if (error instanceof CommunityError) throw error;
      throw new CommunityError("web2_activation_sidecar_unreadable", 503);
    }
  }
  async function save(next: Web2ActivationSidecar) {
    const bytes = canonical(next) + "\n";
    insist(
      Buffer.byteLength(bytes) <= MAX_SIDECAR_BYTES,
      "web2_activation_sidecar_full",
      409,
    );
    const temporary = join(directory, `.web2-activation-${randomUUID()}.tmp`);
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporary, path);
      const parent = await open(directory, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    } finally {
      await unlink(temporary).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "ENOENT") throw e;
      });
    }
    current = structuredClone(next);
  }
  return {
    get value() {
      return current;
    },
    save,
  };
}

// Reconstruct the exact two-call approval from the original plan and the
// configured targets. Local recovery never submits or pins a transaction.
export async function web2ActivationProposal(
  draft: LinuxWeb2Draft,
  targets: {learningRecords:Address;danceVerdicts:Address;communityId:Hex;directoryAddress:Address},
  validFromSeconds:number,
) {
  const profile = parseWeb2ProfileDocument(draft.deployment.directoryProfile);
  const rev2Config = validateWeb2Configuration(
    {
      ...structuredClone(draft.configuration),
      configurationRevision: 2,
      learningRecords: targets.learningRecords,
    },
    profile,
  );
  const rev2Bytes = new TextEncoder().encode(canonical(rev2Config));
  const rev2Sha256 = hashJson(rev2Config);
  const pin = await preparePin(rev2Bytes, "application/json");
  insist(
    Number.isSafeInteger(validFromSeconds) && validFromSeconds > 0,
    "web2_activation_timestamp_invalid",
    503,
  );
  const expiresAtSeconds = validFromSeconds + TEN_YEAR_OWNER_WINDOW_SECONDS;
  insist(
    Number.isSafeInteger(expiresAtSeconds) &&
      expiresAtSeconds <= MAX_OWNER_CONTEXT_EXPIRES_AT_SECONDS,
    "web2_activation_window_invalid",
    503,
  );
  const call0Data = encodeFunctionData({
    abi: directoryV3Abi,
    functionName: "configureHostedCommunity",
    args: [
      targets.communityId,
      1n,
      {
        controller: rev2Config.controller,
        publisher: rev2Config.publisher,
        operatorPayments: rev2Config.operatorPayments,
        learningRecords: rev2Config.learningRecords,
        sha256Digest: rev2Sha256,
        uri: pin.uri,
      },
      hashText(rev2Config.app.origin),
    ],
  }).toLowerCase() as Hex;
  const commandId = hashJson({
    schema: "pirate.web2-dance-configure-owner/1",
    communityId: targets.communityId,
    configurationRevision: 2,
    learningRecords: targets.learningRecords,
    validFromSeconds,
    expiresAtSeconds,
  });
  const cmd = danceCommand(
    {
      chainId: 6343n,
      verifier: targets.danceVerdicts,
      communityId: targets.communityId,
    },
    "configureOwner",
    rev2Config.controller,
    commandId,
    {
      expectedOwnerEpoch: 0n,
      expectedConfigurationRevision: 2n,
      expectedController: rev2Config.controller,
      expectedPublisher: rev2Config.publisher,
      expectedLearningRecords: targets.learningRecords,
      ownerWallet: rev2Config.controller,
      validFromSeconds: BigInt(validFromSeconds),
      expiresAtSeconds: BigInt(expiresAtSeconds),
    },
  );
  const batch = checkedCommunityActivationBatch(
    {
      schema: "pirate.web2-community-activation-batch/1",
      chainId: 6343,
      communityId: targets.communityId,
      calls: [
        { address: targets.directoryAddress, data: call0Data, value: "0" },
        {
          address: targets.danceVerdicts,
          data: cmd.data.toLowerCase() as Hex,
          value: "0",
        },
      ],
    },
    rev2Config.controller,
  );
  const requestDigest = hashJson(batch);
  const sidecar: Web2ActivationSidecar = {
    schema: "pirate.web2-activation-sidecar/1",
    communityId: targets.communityId,
    configurationRevision: 2,
    configurationUri: pin.uri,
    configurationSha256: rev2Sha256,
    learningRecords: targets.learningRecords,
    danceVerdicts: targets.danceVerdicts,
    validFromSeconds,
    expiresAtSeconds,
    commandId,
    commandHash: cmd.hash.toLowerCase() as Hex,
    batch,
    requestDigest,
    transactionHash: null,
    confirmedOnChain: false,
    activationPending: false,
    live: false,
    restartElapsedMs: null,
  };
  return { sidecar, rev2Bytes };
}

export async function createWeb2ActivationSetup(
  directory: string,
  input: {
    activation?: Web2ActivationHostPort;
    pinConfiguration(pin: {
      operationId: Hex;
      uri: string;
      bytes: Uint8Array;
      sha256: Hex;
    }): Promise<void>;
    checkActivationAdmission?(): Promise<void>;
    activateRuntime?(
      activationDigest: string,
    ): Promise<{ restartElapsedMs?: number } | void>;
    now(): number;
  },
) {
  const journal = await createWeb2ActivationJournal(directory);
  const host = input.activation ?? null;
  const chain = host ? ownWeb2ChainAuthority(host.chain) : null;
  const head = async (hash?: Hex) =>
    !journal.value?.live && await host?.firstActivation?.(hash) ? "latest" as const : "safe" as const;

  function snapshot(): Web2ActivationView | null {
    if (!host) return null;
    const j = journal.value;
    if (!j) {
      return {
        required: true,
        prepared: false,
        requestDigest: null,
        batch: null,
        transactionHash: null,
        confirmedOnChain: false,
        pending: false,
        waitingForSafeBlock: false,
        live: false,
        expiresAtSeconds: null,
        restartElapsedMs: null,
      };
    }
    return {
      required: true,
      prepared: true,
      requestDigest: j.requestDigest,
      batch: structuredClone(j.batch),
      transactionHash: j.transactionHash,
      confirmedOnChain: j.confirmedOnChain,
      pending: j.activationPending,
      waitingForSafeBlock: Boolean(
        j.transactionHash && !j.confirmedOnChain && j.activationPending && !j.live,
      ),
      live: j.live,
      expiresAtSeconds: j.expiresAtSeconds,
      restartElapsedMs: j.restartElapsedMs,
    };
  }

  function resolveTargets(draft: LinuxWeb2Draft) {
    insist(host && chain, "web2_activation_unavailable", 503);
    const revisionBinding = web2PrivatePracticeRevisionBinding(host.template);
    insist(
      host.template.dance !== undefined,
      "web2_activation_dance_template_required",
      409,
    );
    const {
      communityId: _draftCommunityId,
      communityKey: _draftCommunityKey,
      installationId: _draftInstallationId,
      ...draftDeployment
    } = draft.deployment.directoryProfile;
    insist(
      canonical(draftDeployment) === canonical(chain.deployment) &&
        canonical(draft.deployment.directoryProfile) ===
          canonical(draft.enrollment.profile),
      "web2_activation_template_mismatch",
      409,
    );
    const profile = parseWeb2ProfileDocument(draft.deployment.directoryProfile);
    const learningRecords =
      revisionBinding.learningContract.toLowerCase() as Address;
    const danceSource = host.template.dance.source;
    const danceVerdicts = danceSource.domain.verifier.toLowerCase() as Address;
    const communityId = draft.enrollment.communityId.toLowerCase() as Hex;
    const directoryAddress = chain.deployment.directory.toLowerCase() as Address;
    insist(
      (revisionBinding.configurationRevision === undefined ||
        revisionBinding.configurationRevision === 2) &&
        profile.communityId === communityId &&
        profile.directory === directoryAddress &&
        danceSource.schema === "pirate.dance-canonical-source/2" &&
        danceSource.domain.chainId === String(profile.chainId) &&
        danceSource.domain.communityId.toLowerCase() === communityId &&
        danceSource.pin.directory.toLowerCase() === directoryAddress &&
        isNonZeroHex32(danceSource.pin.directoryRuntimeHash) &&
        danceSource.pin.directoryRuntimeHash.toLowerCase() ===
          profile.directoryCodeHash.toLowerCase() &&
        danceSource.pin.learningRecords.toLowerCase() === learningRecords &&
        isNonZeroHex32(danceSource.pin.learningRecordsRuntimeHash) &&
        danceSource.pin.posts.toLowerCase() ===
          draft.deployment.posts.address.toLowerCase() &&
        isNonZeroHex32(danceSource.pin.postsRuntimeHash) &&
        danceSource.pin.postsRuntimeHash.toLowerCase() ===
          draft.deployment.posts.runtimeCodeHash.toLowerCase() &&
        isNonZeroHex32(danceSource.pin.executionRule) &&
        /^(0|[1-9][0-9]{0,77})$/.test(danceSource.pin.deploymentBlock) &&
        isNonZeroHex32(danceSource.pin.runtimeCodeHash) &&
        isNonZeroHex32(danceSource.sourceHash),
      "web2_activation_template_mismatch",
      409,
    );
    const expectedSourceHash = danceSourceHash(
      {
        chainId: BigInt(profile.chainId),
        verifier: danceVerdicts,
        communityId,
      },
      {
        directory: directoryAddress,
        directoryRuntimeHash:
          danceSource.pin.directoryRuntimeHash.toLowerCase() as Hex,
        learningRecords,
        learningRecordsRuntimeHash:
          danceSource.pin.learningRecordsRuntimeHash.toLowerCase() as Hex,
        posts: danceSource.pin.posts.toLowerCase() as Address,
        postsRuntimeHash:
          danceSource.pin.postsRuntimeHash.toLowerCase() as Hex,
        executionRule: danceSource.pin.executionRule.toLowerCase() as Hex,
        deploymentBlock: BigInt(danceSource.pin.deploymentBlock),
        runtimeCodeHash: danceSource.pin.runtimeCodeHash.toLowerCase() as Hex,
      },
    ).toLowerCase() as Hex;
    insist(
      danceSource.sourceHash.toLowerCase() === expectedSourceHash,
      "web2_activation_template_mismatch",
      409,
    );
    return {
      profile,
      learningRecords,
      danceVerdicts,
      danceSource,
      danceSourceHash: expectedSourceHash,
      communityId,
      directoryAddress,
      revisionBinding,
    };
  }

  const pinRevision2 = (sidecar: Web2ActivationSidecar, bytes: Uint8Array) => input.pinConfiguration({
    operationId: hashJson({
      schema: "pirate.web2-activation-rev2-pin/1",
      communityId: sidecar.communityId,
      sha256: sidecar.configurationSha256,
    }),
    uri: sidecar.configurationUri,
    bytes,
    sha256: sidecar.configurationSha256,
  });

  async function assertSavedMatchesProposal(
    saved: Web2ActivationSidecar,
    draft: LinuxWeb2Draft,
    targets: ReturnType<typeof resolveTargets>,
  ) {
    insist(
      saved.communityId === targets.communityId &&
        saved.learningRecords === targets.learningRecords &&
        saved.danceVerdicts === targets.danceVerdicts,
      "web2_activation_sidecar_changed",
      409,
    );
    const { sidecar: expected } = await web2ActivationProposal(
      draft,
      targets,
      saved.validFromSeconds,
    );
    insist(
      saved.schema === expected.schema &&
        saved.communityId === expected.communityId &&
        saved.configurationRevision === expected.configurationRevision &&
        saved.configurationUri === expected.configurationUri &&
        saved.configurationSha256 === expected.configurationSha256 &&
        saved.learningRecords === expected.learningRecords &&
        saved.danceVerdicts === expected.danceVerdicts &&
        saved.validFromSeconds === expected.validFromSeconds &&
        saved.expiresAtSeconds === expected.expiresAtSeconds &&
        saved.commandId === expected.commandId &&
        saved.commandHash === expected.commandHash &&
        saved.requestDigest === expected.requestDigest &&
        canonical(saved.batch) === canonical(expected.batch),
      "web2_activation_sidecar_changed",
      409,
    );
  }

  function assertDirectoryRevision2(
    read: Awaited<ReturnType<typeof readWeb2Community>>,
    saved: Web2ActivationSidecar,
    draft: LinuxWeb2Draft,
    targets: ReturnType<typeof resolveTargets>,
  ) {
    const rev1 = read.history[0];
    const evidenceLog = read.configurationEvidence.log;
    insist(
      read.config.configurationRevision === 2 &&
        read.history.length === 2 &&
        rev1 &&
        canonical(rev1) === canonical(draft.configuration) &&
        rev1.configurationRevision === 1 &&
        rev1.learningRecords === zeroAddress &&
        read.config.communityId === draft.configuration.communityId &&
        read.config.controller === draft.configuration.controller &&
        read.config.publisher === draft.configuration.publisher &&
        read.config.operatorPayments === draft.configuration.operatorPayments &&
        read.config.app.origin === draft.origin &&
        read.config.postsContract === draft.configuration.postsContract &&
        read.config.learningRecords.toLowerCase() ===
          saved.learningRecords.toLowerCase() &&
        hashJson(read.config) === saved.configurationSha256 &&
        evidenceLog.args.communityId.toLowerCase() === targets.communityId &&
        evidenceLog.args.revision === 2n &&
        evidenceLog.args.controller.toLowerCase() ===
          draft.configuration.controller.toLowerCase() &&
        evidenceLog.args.publisher.toLowerCase() ===
          draft.configuration.publisher.toLowerCase() &&
        evidenceLog.args.operatorPayments.toLowerCase() ===
          draft.configuration.operatorPayments.toLowerCase() &&
        evidenceLog.args.learningRecords.toLowerCase() ===
          saved.learningRecords.toLowerCase() &&
        evidenceLog.args.sha256Digest.toLowerCase() ===
          saved.configurationSha256 &&
        evidenceLog.args.uri === saved.configurationUri,
      "web2_activation_configuration_mismatch",
      409,
    );
    return evidenceLog;
  }

  /** Safe does not hold this community's records yet. Anything else is a fault. */
  function missingAtSafe(error: unknown) {
    const revert = error instanceof BaseError
      ? error.walk(part => part instanceof ContractFunctionRevertedError) : undefined;
    return (revert instanceof ContractFunctionRevertedError &&
        revert.data?.errorName === "UnknownCommunity") ||
      (error instanceof CommunityError &&
        ["directory_not_confirmed", "configuration_history_missing"].includes(error.code));
  }

  // When a signed activation outlives the browser reply, a lagging safe
  // reader can see revision one or no community at all. A newer canonical
  // record can explain the delay. It must not supply the missing authority.
  async function activationDirectory(
    draft: LinuxWeb2Draft,
    targets: ReturnType<typeof resolveTargets>,
    options: { discover?: Web2ActivationSidecar; hash?: Hex; includedAt?: bigint } = {},
  ) {
    insist(chain, "web2_activation_unavailable", 503);
    const authority = chain;
    const readAt = (
      tag: "safe" | "latest",
      diagnostic = false,
      registration?: { transactionHash: Hex; blockNumber: bigint; blockHash: Hex },
    ) =>
      readWeb2Community(
        authority.client, targets.profile,
        { now: authority.now, maxSafeBlockAgeSeconds: authority.maxSafeBlockAgeSeconds },
        authority.send, diagnostic ? undefined : authority.cache, undefined, tag,
        tag === "latest" ? registration : undefined,
      );
    if (await head(options.hash) === "latest") {
      // A provider can show a receipt before the same node, or another one, has
      // the block or its events. Until then this read says nothing about the
      // activation. Ask again here; the owner's request does not have to fail.
      for (const until = Date.now() + INCLUDED_READ_WAIT_MS;;) {
        const anchor = await liveWeb2RegistrationAnchor(authority.client, draft);
        try {
          const read = await readAt("latest", false, anchor);
          if (options.includedAt === undefined || read.blockNumber >= options.includedAt) return read;
        } catch (error) {
          const retryableHistory =
            options.includedAt !== undefined &&
            error instanceof CommunityError &&
            error.code === "configuration_history_missing";
          let retryableLag = false;
          if (
            options.includedAt !== undefined &&
            anchor !== undefined &&
            error instanceof CommunityError &&
            error.code === "directory_registration_event_mismatch"
          ) {
            const latest = await authority.client.getBlock({ blockTag: "latest" }).catch(() => null);
            retryableLag =
              latest !== null &&
              typeof latest.number === "bigint" &&
              latest.number < anchor.blockNumber;
          }
          if (!retryableHistory && !retryableLag) throw error;
        }
        if (Date.now() >= until) throw new CommunityError("web2_activation_safe_block_pending", 503);
        await delay(250);
      }
    }

    let stable: Awaited<ReturnType<typeof readAt>>;
    try {
      stable = await readAt("safe");
    } catch (error) {
      if (!missingAtSafe(error)) throw error;
      const safe = await authority.client.getBlock({ blockTag: "safe" });
      const current = await (async () =>
        readAt("latest", true, await liveWeb2RegistrationAnchor(authority.client, draft)))().catch(() => null);
      if (current?.eligibility.status === "available" && current.history[0] &&
          canonical(current.history[0]) === canonical(draft.configuration) &&
          typeof safe.number === "bigint" && current.configurationEvidence.log.blockNumber > safe.number)
        throw new CommunityError("web2_activation_safe_block_pending", 503);
      throw error;
    }
    if (options.discover && stable.eligibility.status === "available" &&
        stable.config.configurationRevision === 1 &&
        canonical(stable.config) === canonical(draft.configuration)) {
      const anchor = await liveWeb2RegistrationAnchor(authority.client, draft);
      const current = await readAt("latest", true, anchor);
      // A block ahead of this server's clock is no answer. It is asked again.
      if (current.eligibility.status !== "available")
        throw unusableRead(current.eligibility, "web2_activation_directory_unavailable");
      if (current.config.configurationRevision === 2 &&
          assertDirectoryRevision2(current, options.discover, draft, targets).blockNumber > stable.blockNumber)
        throw new CommunityError("web2_activation_safe_block_pending", 503);
    }
    return stable;
  }

  async function discoverCompletedActivationHash(
    saved: Web2ActivationSidecar,
    draft: LinuxWeb2Draft,
    targets: ReturnType<typeof resolveTargets>,
    from = 0n,
  ): Promise<Hex> {
    insist(host && chain, "web2_activation_unavailable", 503);
    const read = await activationDirectory(draft, targets, { discover: saved });
    if (read.eligibility.status !== "available") {
      throw unusableRead(read.eligibility, "web2_activation_directory_unavailable");
    }
    // An older view does not have the block that is asked about.
    insist(read.blockNumber >= from, "web2_activation_safe_block_pending", 503);
    if (read.config.configurationRevision === 1) {
      insist(
        read.history.length === 1 &&
          canonical(read.config) === canonical(draft.configuration),
        "web2_activation_configuration_mismatch",
        409,
      );
      throw new CommunityError("web2_activation_transaction_required", 409);
    }
    const evidenceLog = assertDirectoryRevision2(read, saved, draft, targets);
    const rawTxHash = evidenceLog.transactionHash;
    insist(
      isNonZeroHex32(rawTxHash) && rawTxHash.toLowerCase() !== zeroHash,
      "web2_activation_configuration_mismatch",
      409,
    );
    return bytes32(rawTxHash.toLowerCase());
  }

  async function verifyConfirmedOnChain(
    saved: Web2ActivationSidecar,
    draft: LinuxWeb2Draft,
    targets: ReturnType<typeof resolveTargets>,
    txHash: Hex,
    options?: { requireAtomicDualActivation?: boolean },
  ) {
    insist(host && chain, "web2_activation_unavailable", 503);
    const normalizedTxHash = bytes32(txHash.toLowerCase());
    let receipt: TransactionReceiptLike;
    try {
      receipt = await chain.client.getTransactionReceipt({
        hash: normalizedTxHash,
      });
    } catch (error) {
      throw new CommunityError(
        error instanceof TransactionReceiptNotFoundError
          ? "web2_activation_transaction_pending"
          : "web2_activation_directory_unavailable",
        503,
      );
    }
    insist(!isEarlyReceipt(receipt), "web2_activation_transaction_pending", 503);
    insist(
      receipt.status === "success",
      "web2_activation_transaction_reverted",
      409,
    );
    insist(
      receipt.transactionHash.toLowerCase() === normalizedTxHash,
      "web2_activation_configuration_mismatch",
      409,
    );
    const profile = targets.profile;
    const read = await activationDirectory(draft, targets,
      { hash: normalizedTxHash, includedAt: receipt.blockNumber });
    if (read.eligibility.status !== "available") {
      throw unusableRead(read.eligibility, "web2_activation_directory_unavailable");
    }
    insist(
      read.blockNumber >= receipt.blockNumber,
      "web2_activation_safe_block_pending",
      503,
    );
    const evidenceLog = assertDirectoryRevision2(read, saved, draft, targets);
    insist(
      evidenceLog.transactionHash.toLowerCase() === normalizedTxHash &&
        evidenceLog.blockNumber === receipt.blockNumber &&
        evidenceLog.blockHash.toLowerCase() === receipt.blockHash.toLowerCase(),
      "web2_activation_configuration_mismatch",
      409,
    );
    verifyDirectoryReceiptEvents(receipt, {
      directory: profile.directory,
      communityId: targets.communityId,
      revision: 2n,
      controller: draft.configuration.controller,
      publisher: draft.configuration.publisher,
      operatorPayments: draft.configuration.operatorPayments,
      learningRecords: saved.learningRecords,
      sha256Digest: saved.configurationSha256,
      uri: saved.configurationUri,
      originSha256: hashText(draft.origin),
    });

    const requireAtomic = options?.requireAtomicDualActivation === true;
    const expectedResourceId = walletResource(draft.configuration.controller);
    let atomicDanceEvent: { committedAtSeconds: bigint } | null = null;
    let txBlockTimestamp: bigint | null = null;

    if (requireAtomic) {
      let canonicalTx: Awaited<ReturnType<typeof canonicalReceiptTransaction>>;
      try {
        canonicalTx = await canonicalReceiptTransaction(chain.client, {
          hash: normalizedTxHash,
          receipt,
          head: read.blockNumber,
        });
      } catch (error) {
        if (error instanceof CanonicalTransactionError) throw error;
        throw new CommunityError("web2_activation_directory_unavailable", 503);
      }
      txBlockTimestamp = canonicalTx.block.timestamp;
      atomicDanceEvent = verifyDanceReceiptEvent(receipt, {
        danceVerdicts: saved.danceVerdicts,
        caller: draft.configuration.controller,
        commandId: saved.commandId,
        commandHash: saved.commandHash,
        resourceId: expectedResourceId,
      });
      insist(
        atomicDanceEvent.committedAtSeconds === txBlockTimestamp,
        "web2_activation_onchain_effect_incomplete",
        409,
      );

      const regOp = draft.enrollment.operations.find(
        (op) => op.kind === "registration" && op.state === "consumed",
      );
      insist(
        regOp !== undefined &&
          isNonZeroHex32(regOp.transactionHash) &&
          regOp.receipt !== null,
        "web2_activation_configuration_mismatch",
        409,
      );
      const regReceiptMeta = object(regOp.receipt);
      insist(
        typeof regReceiptMeta.blockNumber === "string" &&
          /^(0|[1-9][0-9]{0,77})$/.test(regReceiptMeta.blockNumber) &&
          isNonZeroHex32(regReceiptMeta.blockHash) &&
          isNonZeroHex32(regReceiptMeta.transactionHash),
        "web2_activation_configuration_mismatch",
        409,
      );
      const regTxHash = bytes32(regOp.transactionHash.toLowerCase());
      const regBlockNumber = BigInt(regReceiptMeta.blockNumber);
      const regBlockHash = regReceiptMeta.blockHash.toLowerCase();
      insist(
        regReceiptMeta.transactionHash.toLowerCase() === regTxHash &&
          normalizedTxHash !== regTxHash,
        "web2_activation_configuration_mismatch",
        409,
      );
      let regReceipt: TransactionReceiptLike;
      try {
        regReceipt = await chain.client.getTransactionReceipt({
          hash: regTxHash,
        });
      } catch {
        throw new CommunityError(
          "original_install_transaction_unavailable",
          503,
        );
      }
      insist(!isEarlyReceipt(regReceipt), "web2_activation_transaction_pending", 503);
      insist(
        regReceipt.status === "success" &&
          regReceipt.transactionHash.toLowerCase() === regTxHash &&
          receipt.blockNumber >= regReceipt.blockNumber &&
          read.blockNumber >= regReceipt.blockNumber,
        "web2_activation_configuration_mismatch",
        409,
      );
      // A registration recorded before safe can be included again elsewhere.
      // Only its block may differ, and only once the recorded block is gone.
      if (
        regReceipt.blockNumber !== regBlockNumber ||
        regReceipt.blockHash.toLowerCase() !== regBlockHash
      ) {
        insist(
          (await host?.registrationMayMove?.()) === true,
          "web2_activation_configuration_mismatch",
          409,
        );
        insist(
          await registrationBlockReplaced(chain.client, regReceiptMeta),
          "install_chain_reorganized",
          503,
        );
      }
      try {
        await canonicalReceiptTransaction(chain.client, {
          hash: regTxHash,
          receipt: regReceipt,
          head: read.blockNumber,
        });
      } catch (error) {
        if (error instanceof CanonicalTransactionError) throw error;
        throw new CommunityError(
          "original_install_transaction_unavailable",
          503,
        );
      }
      verifyDirectoryReceiptEvents(regReceipt, {
        directory: profile.directory,
        communityId: targets.communityId,
        revision: 1n,
        controller: draft.configuration.controller,
        publisher: draft.configuration.publisher,
        operatorPayments: draft.configuration.operatorPayments,
        learningRecords: zeroAddress,
        sha256Digest: hashJson(draft.configuration),
        uri: draft.enrollment.configurationUri,
        originSha256: hashText(draft.origin),
      });
    }

    const [learningAdmitted, danceAdmitted, ownerCtx] = await Promise.all([
      chain.client.readContract({
        address: saved.learningRecords,
        abi: learningResultsV5Abi,
        functionName: "isAdmitted",
        blockNumber: read.blockNumber,
      }),
      chain.client.readContract({
        address: saved.danceVerdicts,
        abi: danceVerdictsAbi,
        functionName: "isAdmitted",
        blockNumber: read.blockNumber,
      }),
      chain.client.readContract({
        address: saved.danceVerdicts,
        abi: danceVerdictsAbi,
        functionName: "ownerContext",
        blockNumber: read.blockNumber,
      }),
    ]);

    const [
      epoch,
      configurationRevision,
      controller,
      wallet,
      validFromSeconds,
      expiresAtSeconds,
    ] = ownerCtx as readonly [bigint, bigint, Address, Address, bigint, bigint];
    insist(
      Boolean(learningAdmitted) === true &&
        Boolean(danceAdmitted) === true &&
        epoch === 1n &&
        configurationRevision === 2n &&
        controller.toLowerCase() ===
          draft.configuration.controller.toLowerCase() &&
        wallet.toLowerCase() === draft.configuration.controller.toLowerCase() &&
        validFromSeconds === BigInt(saved.validFromSeconds) &&
        expiresAtSeconds === BigInt(saved.expiresAtSeconds),
      "web2_activation_onchain_effect_incomplete",
      409,
    );

    if (requireAtomic) {
      insist(
        read.blockNumber >= BigInt(draft.deployment.posts.deploymentBlock) &&
          read.blockNumber >= BigInt(targets.danceSource.pin.deploymentBlock),
        "web2_activation_contracts_not_deployed",
        409,
      );
      const [
        postsCode,
        lrCode,
        dvCode,
        lrCommunityId,
        dvCommunityId,
        dvLearning,
        dvDirectory,
        dvSourceHash,
        cmdReceipt,
      ] = await Promise.all([
        chain.client.getCode({
          address: draft.deployment.posts.address,
          blockNumber: read.blockNumber,
        }),
        chain.client.getCode({
          address: saved.learningRecords,
          blockNumber: read.blockNumber,
        }),
        chain.client.getCode({
          address: saved.danceVerdicts,
          blockNumber: read.blockNumber,
        }),
        chain.client.readContract({
          address: saved.learningRecords,
          abi: learningResultsV5Abi,
          functionName: "communityId",
          blockNumber: read.blockNumber,
        }),
        chain.client.readContract({
          address: saved.danceVerdicts,
          abi: danceVerdictsAbi,
          functionName: "communityId",
          blockNumber: read.blockNumber,
        }),
        chain.client.readContract({
          address: saved.danceVerdicts,
          abi: danceVerdictsAbi,
          functionName: "learningRecords",
          blockNumber: read.blockNumber,
        }),
        chain.client.readContract({
          address: saved.danceVerdicts,
          abi: danceVerdictsAbi,
          functionName: "directory",
          blockNumber: read.blockNumber,
        }),
        chain.client.readContract({
          address: saved.danceVerdicts,
          abi: danceVerdictsAbi,
          functionName: "sourceHash",
          blockNumber: read.blockNumber,
        }),
        chain.client.readContract({
          address: saved.danceVerdicts,
          abi: danceVerdictsAbi,
          functionName: "commandReceipts",
          args: [draft.configuration.controller, saved.commandId],
          blockNumber: read.blockNumber,
        }),
      ]);
      insist(
        postsCode &&
          postsCode !== "0x" &&
          keccak256(postsCode).toLowerCase() ===
            draft.deployment.posts.runtimeCodeHash.toLowerCase() &&
          lrCode &&
          lrCode !== "0x" &&
          keccak256(lrCode).toLowerCase() ===
            targets.danceSource.pin.learningRecordsRuntimeHash.toLowerCase() &&
          dvCode &&
          dvCode !== "0x" &&
          keccak256(dvCode).toLowerCase() ===
            targets.danceSource.pin.runtimeCodeHash.toLowerCase(),
        "web2_activation_contracts_not_deployed",
        409,
      );
      const [
        receiptCommandHash,
        receiptOperation,
        receiptResourceId,
        receiptResourceEpoch,
        receiptCommittedAtSeconds,
      ] = cmdReceipt as readonly [Hex, number, Hex, bigint, bigint];
      insist(
        (lrCommunityId as Hex).toLowerCase() === targets.communityId &&
          (dvCommunityId as Hex).toLowerCase() === targets.communityId &&
          (dvLearning as Address).toLowerCase() === saved.learningRecords &&
          (dvDirectory as Address).toLowerCase() === profile.directory &&
          (dvSourceHash as Hex).toLowerCase() === targets.danceSourceHash &&
          receiptCommandHash.toLowerCase() === saved.commandHash &&
          Number(receiptOperation) === danceOperation.configureOwner &&
          receiptResourceId.toLowerCase() === expectedResourceId &&
          receiptResourceEpoch === 1n &&
          receiptCommittedAtSeconds > 0n &&
          receiptCommittedAtSeconds === atomicDanceEvent!.committedAtSeconds,
        "web2_activation_onchain_effect_incomplete",
        409,
      );
    }

    const safeBlock = await chain.client.getBlock({
      blockNumber: read.blockNumber,
    });
    const nowAfterReads = chain.now();
    insist(
      safeBlock.hash === read.blockHash &&
        nowAfterReads >= safeBlock.timestamp &&
        (txBlockTimestamp === null || txBlockTimestamp <= safeBlock.timestamp),
      "web2_activation_safe_block_reorganized",
      503,
    );
    if (nowAfterReads - safeBlock.timestamp > chain.maxSafeBlockAgeSeconds) {
      const error = new CommunityError("web2_safe_block_stale", 503);
      error.cause = {
        reason: "safe_block_stale",
        evaluatedAt: nowAfterReads,
        safeBlockAgeSeconds: nowAfterReads - safeBlock.timestamp,
      };
      throw error;
    }
  }

  const UNSETTLED_ACTIVATION_CODES = new Set([
    "web2_activation_transaction_pending",
    "web2_activation_safe_block_pending",
  ]);

  /** The transaction that turned the activities on, or null while the network
   * is still confirming. An earlier approval can have done it, for one in a
   * wallet window that closed early or in a second tab. The recorded one then
   * fails or never lands, so the chain decides which of them counts. */
  async function settledActivation(
    saved: Web2ActivationSidecar,
    draft: LinuxWeb2Draft,
    targets: ReturnType<typeof resolveTargets>,
    txHash: Hex,
  ): Promise<Hex | null> {
    try {
      await verifyConfirmedOnChain(saved, draft, targets, txHash);
      return txHash;
    } catch (error) {
      if (!(error instanceof CommunityError)) throw error;
      const reverted = error.code === "web2_activation_transaction_reverted";
      if (!reverted && !UNSETTLED_ACTIVATION_CODES.has(error.code)) throw error;
      // A signed record on the host names its transaction, and only that one counts.
      if ((await host?.activationRecorded?.()) !== false) {
        if (reverted) throw error;
        return null;
      }
      if (reverted) {
        const failedAt = await finalFailure(txHash);
        if (failedAt === null) return null;
        const settled = await completedActivation(saved, draft, targets, failedAt);
        if (settled === "none") {
          // The same prepared approval, free for a new transaction.
          await journal.save({
            ...saved,
            transactionHash: null,
            confirmedOnChain: false,
            activationPending: false,
          });
          throw new CommunityError("web2_activation_approval_failed", 409);
        }
        // The network gives two answers about one transaction.
        if (settled === txHash) throw error;
        return settled;
      }
      if (error.code !== "web2_activation_transaction_pending") return null;
      try {
        const settled = await completedActivation(saved, draft, targets);
        return settled === "none" || settled === txHash ? null : settled;
      } catch (other) {
        // This transaction can still land. Only other settings end the wait.
        if (other instanceof CommunityError && other.status === 409 && other.code.startsWith("web2_activation_"))
          throw other;
        return null;
      }
    }
  }

  /** The block in which this transaction failed, once it is safe and still
   * there. A block that is not safe can be replaced, and the transaction then
   * succeed. */
  async function finalFailure(txHash: Hex): Promise<bigint | null> {
    insist(chain, "web2_activation_unavailable", 503);
    try {
      const safe = await chain.client.getBlock({ blockTag: "safe" });
      const receipt = await chain.client.getTransactionReceipt({ hash: txHash });
      if (receipt.status !== "reverted" || receipt.transactionHash.toLowerCase() !== txHash ||
          typeof safe.number !== "bigint" || receipt.blockNumber > safe.number) return null;
      const block = await chain.client.getBlock({ blockNumber: receipt.blockNumber });
      return isBlockHash(block.hash) && block.hash.toLowerCase() === receipt.blockHash.toLowerCase() ? receipt.blockNumber : null;
    } catch {
      throw new CommunityError("web2_activation_directory_unavailable", 503);
    }
  }

  /** The transaction that put exactly the approved settings in place, "none"
   * while the community has its first settings, or null until the network has
   * confirmed it. Any other settings are refused. */
  async function completedActivation(
    saved: Web2ActivationSidecar,
    draft: LinuxWeb2Draft,
    targets: ReturnType<typeof resolveTargets>,
    from?: bigint,
  ): Promise<Hex | "none" | null> {
    try {
      const hash = await discoverCompletedActivationHash(saved, draft, targets, from);
      if (hash !== saved.transactionHash)
        await verifyConfirmedOnChain(saved, draft, targets, hash, { requireAtomicDualActivation: true });
      return hash;
    } catch (error) {
      if (!(error instanceof CommunityError))
        throw new CommunityError("web2_activation_directory_unavailable", 503);
      if (error.code === "web2_activation_transaction_required") return "none";
      if (UNSETTLED_ACTIVATION_CODES.has(error.code)) return null;
      throw error;
    }
  }

  async function completeConfirmedActivation(
    base: Web2ActivationSidecar,
    draft: LinuxWeb2Draft,
    txHash: Hex,
  ) {
    insist(host && chain, "web2_activation_unavailable", 503);
    const confirmed: Web2ActivationSidecar = {
      ...base,
      transactionHash: txHash,
      confirmedOnChain: true,
      activationPending: true,
    };
    await journal.save(confirmed);
    if (host.firstActivation) await retainActivationTransaction(directory, chain.client, txHash);
    await input.checkActivationAdmission?.();
    const activationDigest = await host.activate(
      {
        configurationRevision: confirmed.configurationRevision,
        configurationUri: confirmed.configurationUri,
        configurationSha256: confirmed.configurationSha256,
        activationTransactionHash: txHash,
        danceOwnerContextExpiresAtSeconds: confirmed.expiresAtSeconds,
      },
      draft,
    );
    const runtimeResult = await input.activateRuntime?.(activationDigest);
    const restartElapsedMs =
      typeof runtimeResult?.restartElapsedMs === "number"
        ? runtimeResult.restartElapsedMs
        : confirmed.restartElapsedMs;
    await journal.save({
      ...confirmed,
      activationPending: false,
      live: true,
      restartElapsedMs,
    });
  }

  async function act(
    action: string,
    body: Record<string, unknown>,
    draft: LinuxWeb2Draft,
  ) {
    insist(host && chain, "web2_activation_unavailable", 503);
    const targets = resolveTargets(draft);
    if (action === "activation-prepare") {
      exact(body, []);
      if (journal.value) {
        if (journal.value.live) {
          insist(
            journal.value.communityId === targets.communityId &&
              journal.value.learningRecords === targets.learningRecords &&
              journal.value.danceVerdicts === targets.danceVerdicts,
            "web2_activation_sidecar_changed",
            409,
          );
          return;
        }
        await assertSavedMatchesProposal(journal.value, draft, targets);
        return;
      }
      const read = await activationDirectory(draft, targets);
      if (read.eligibility.status !== "available") {
        throw unusableRead(read.eligibility, "web2_activation_directory_unavailable");
      }
      insist(
        read.config.configurationRevision === 1 &&
          canonical(read.config) === canonical(draft.configuration),
        "web2_activation_rev1_required",
        409,
      );
      const safeBlock = await chain.client.getBlock({
        blockNumber: read.blockNumber,
      });
      const nowAfterSafeBlock = chain.now();
      insist(
        safeBlock.hash === read.blockHash &&
          nowAfterSafeBlock >= safeBlock.timestamp,
        "web2_activation_safe_block_reorganized",
        503,
      );
      if (nowAfterSafeBlock - safeBlock.timestamp > chain.maxSafeBlockAgeSeconds) {
        const error = new CommunityError("web2_safe_block_stale", 503);
        error.cause = {
          reason: "safe_block_stale",
          evaluatedAt: nowAfterSafeBlock,
          safeBlockAgeSeconds: nowAfterSafeBlock - safeBlock.timestamp,
        };
        throw error;
      }
      const [lrCode, dvCode, lrCommunityId, dvCommunityId, dvLearning] =
        await Promise.all([
          chain.client.getCode({
            address: targets.learningRecords,
            blockNumber: read.blockNumber,
          }),
          chain.client.getCode({
            address: targets.danceVerdicts,
            blockNumber: read.blockNumber,
          }),
          chain.client.readContract({
            address: targets.learningRecords,
            abi: learningResultsV5Abi,
            functionName: "communityId",
            blockNumber: read.blockNumber,
          }),
          chain.client.readContract({
            address: targets.danceVerdicts,
            abi: danceVerdictsAbi,
            functionName: "communityId",
            blockNumber: read.blockNumber,
          }),
          chain.client.readContract({
            address: targets.danceVerdicts,
            abi: danceVerdictsAbi,
            functionName: "learningRecords",
            blockNumber: read.blockNumber,
          }),
        ]);
      // Dance's runtime contains its deployment block. The exact code shows that
      // the reviewed deployments are still on the chain, before the owner signs.
      insist(
        lrCode &&
          keccak256(lrCode) ===
            targets.danceSource.pin.learningRecordsRuntimeHash.toLowerCase() &&
          dvCode &&
          keccak256(dvCode) ===
            targets.danceSource.pin.runtimeCodeHash.toLowerCase() &&
          (lrCommunityId as Hex).toLowerCase() === targets.communityId &&
          (dvCommunityId as Hex).toLowerCase() === targets.communityId &&
          (dvLearning as Address).toLowerCase() === targets.learningRecords,
        "web2_activation_contracts_not_deployed",
        409,
      );
      const { sidecar, rev2Bytes } = await web2ActivationProposal(
        draft, targets, Number(safeBlock.timestamp),
      );
      await pinRevision2(sidecar, rev2Bytes);
      await journal.save(sidecar);
      return;
    }

    const saved = journal.value;
    insist(saved, "web2_activation_prepare_required", 409);
    insist(
      saved.communityId === targets.communityId &&
        saved.learningRecords === targets.learningRecords &&
        saved.danceVerdicts === targets.danceVerdicts,
      "web2_activation_sidecar_changed",
      409,
    );
    if (action === "activation-confirm") {
      const hasTx = Object.hasOwn(body, "transactionHash");
      if (hasTx) {
        exact(body, ["transactionHash", "requestDigest"]);
        insist(
          body.requestDigest === saved.requestDigest,
          "web2_activation_request_changed",
          409,
        );
      } else {
        exact(body, []);
      }
      const txHash = hasTx
        ? bytes32(String(body.transactionHash).toLowerCase())
        : saved.transactionHash;
      insist(txHash, "web2_activation_transaction_required", 409);
      if (saved.transactionHash !== null) {
        insist(
          saved.transactionHash === txHash,
          "web2_activation_transaction_changed",
          409,
        );
      }
      if (saved.live) return;
      await assertSavedMatchesProposal(saved, draft, targets);
      let current = saved;
      if (saved.transactionHash === null || !saved.activationPending) {
        current = {
          ...saved,
          transactionHash: txHash,
          activationPending: true,
        };
        await journal.save(current);
      }
      const settled = await settledActivation(current, draft, targets, txHash);
      if (settled) await completeConfirmedActivation(current, draft, settled);
      return;
    }

    if (action === "activation-reconcile") {
      exact(body, []);
      if (saved.live) return;
      await assertSavedMatchesProposal(saved, draft, targets);
      let txHash = saved.transactionHash;
      if (txHash === null) {
        const recoveredTxHash = await discoverCompletedActivationHash(
          saved,
          draft,
          targets,
        );
        await verifyConfirmedOnChain(saved, draft, targets, recoveredTxHash, {
          requireAtomicDualActivation: true,
        });
        txHash = recoveredTxHash;
      } else {
        const settled = await settledActivation(saved, draft, targets, txHash);
        if (!settled) {
          if (!saved.activationPending) {
            await journal.save({
              ...saved,
              activationPending: true,
            });
          }
          if (host.firstActivation) await resendActivationTransaction(directory, chain.client, txHash);
          return;
        }
        txHash = settled;
      }
      await completeConfirmedActivation(saved, draft, txHash);
      return;
    }

    insist(false, "unknown_web2_action", 404);
  }

  /** Whether an accepted first activation is safe, still confirming, or gone.
   * Its signed record names one transaction, and only that one can settle it. */
  async function confirmation(draft: LinuxWeb2Draft): Promise<"settled" | "confirming" | "lost"> {
    const saved = journal.value;
    if (!host?.firstActivation || !chain || !saved?.live || !saved.transactionHash) return "settled";
    try {
      return await host.firstActivation(saved.transactionHash) ? "confirming" : "settled";
    } catch (error) {
      if (!(error instanceof CommunityError) ||
        !["web2_activation_transaction_pending", "web2_activation_receipt_mismatch"].includes(error.code)) throw error;
    }
    // A provider can forget an old receipt. Safe history still has the revision.
    const targets = resolveTargets(draft);
    try {
      const read = await readWeb2Community(chain.client, targets.profile,
        { now: chain.now, maxSafeBlockAgeSeconds: chain.maxSafeBlockAgeSeconds }, chain.send, chain.cache);
      return read.config.configurationRevision >= 2 ? "settled" : "lost";
    } catch (error) {
      if (missingAtSafe(error)) return "lost";
      throw error;
    }
  }

  /** Wait for the same transaction again. The host keeps its signed record, so
   * completing it a second time changes nothing there. */
  async function reopen() {
    const saved = journal.value;
    if (saved?.live) await journal.save({ ...saved, confirmedOnChain: false, activationPending: true, live: false });
  }

  /** Offer the owner's same signed transaction again while it is missing.
   * Returns false once there is nothing left to offer. */
  async function resend() {
    const saved = journal.value;
    if (!host?.firstActivation || !chain || !saved || saved.live || !saved.activationPending || !saved.transactionHash)
      return false;
    return resendActivationTransaction(directory, chain.client, saved.transactionHash);
  }

  async function rev2Document(
    draft: LinuxWeb2Draft,
    targets: ReturnType<typeof resolveTargets>,
  ) {
    const profile = parseWeb2ProfileDocument(draft.deployment.directoryProfile);
    const rev2Config = validateWeb2Configuration(
      {
        ...structuredClone(draft.configuration),
        configurationRevision: 2,
        learningRecords: targets.learningRecords,
      },
      profile,
    );
    const bytes = new TextEncoder().encode(canonical(rev2Config));
    const sha256 = hashJson(rev2Config);
    const pin = await preparePin(bytes, "application/json");
    return {
      operationId: hashJson({
        schema: "pirate.web2-activation-rev2-pin/1",
        communityId: targets.communityId,
        sha256,
      }),
      uri: pin.uri,
      bytes,
      sha256,
    };
  }

  /** Reconstructs the rev 2 configuration document from the saved terms, or
   * from a pending setup_pins upload whose first attempt failed before the
   * sidecar was written. Returns null if rev 2 has not been started. */
  async function configurationDocument(
    draft: LinuxWeb2Draft,
    hasPendingUpload?: (operationId: Hex) => Promise<boolean>,
  ) {
    if (!host) return null;
    const saved = journal.value;
    if (saved) {
      const targets = resolveTargets(draft);
      await assertSavedMatchesProposal(saved, draft, targets);
      const { sidecar, rev2Bytes } = await web2ActivationProposal(draft, targets, saved.validFromSeconds);
      return {
        operationId: hashJson({
          schema: "pirate.web2-activation-rev2-pin/1",
          communityId: sidecar.communityId,
          sha256: sidecar.configurationSha256,
        }),
        uri: sidecar.configurationUri,
        bytes: rev2Bytes,
        sha256: sidecar.configurationSha256,
      };
    }
    if (!hasPendingUpload) return null;
    let doc: Awaited<ReturnType<typeof rev2Document>>;
    try {
      doc = await rev2Document(draft, resolveTargets(draft));
    } catch {
      return null;
    }
    return (await hasPendingUpload(doc.operationId)) ? doc : null;
  }

  /** Pins the configuration of a prepared activation again, from the saved terms. */
  async function pinAgain(draft: LinuxWeb2Draft) {
    const doc = await configurationDocument(draft);
    if (!doc) return;
    await input.pinConfiguration(doc);
  }

  return {
    snapshot,
    act,
    configurationDocument,
    pinAgain,
    confirmation,
    reopen,
    resend,
  };
}
