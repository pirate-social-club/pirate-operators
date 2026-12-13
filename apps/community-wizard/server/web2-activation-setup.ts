import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import {
  encodeFunctionData,
  TransactionReceiptNotFoundError,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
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
import { danceCommand } from "../../../packages/dance-chain/v2/wire.ts";
import { learningResultsV5Abi } from "../../../packages/protocol/generated/learning-results-v5.ts";
import type { Web2ActivationBatchData } from "../../../deploy/linux/web2-operator-inputs.ts";
import {
  ownWeb2ChainAuthority,
  type Web2ChainAuthority,
} from "../../../deploy/linux/web2-profile-authority.ts";
import {
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "../../../deploy/linux/web2-private-practice-release.ts";
import { checkedCommunityActivationBatch } from "../src/web2-moss-window.ts";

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

async function createWeb2ActivationJournal(directory: string) {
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
    const learningRecords = revisionBinding.learningContract.toLowerCase() as Address;
    const danceVerdicts =
      host.template.dance.source.domain.verifier.toLowerCase() as Address;
    const communityId = draft.enrollment.communityId.toLowerCase() as Hex;
    const directoryAddress = chain.deployment.directory.toLowerCase() as Address;
    insist(
      host.template.dance.source.domain.communityId.toLowerCase() ===
        communityId &&
        host.template.dance.source.pin.directory.toLowerCase() ===
          directoryAddress &&
        host.template.dance.source.pin.learningRecords.toLowerCase() ===
          learningRecords,
      "web2_activation_template_mismatch",
      409,
    );
    return {
      learningRecords,
      danceVerdicts,
      communityId,
      directoryAddress,
      revisionBinding,
    };
  }

  async function verifyConfirmedOnChain(
    saved: Web2ActivationSidecar,
    draft: LinuxWeb2Draft,
    txHash: Hex,
  ) {
    insist(host && chain, "web2_activation_unavailable", 503);
    let receipt: Awaited<ReturnType<typeof chain.client.getTransactionReceipt>>;
    try {
      receipt = await chain.client.getTransactionReceipt({ hash: txHash });
    } catch (error) {
      throw new CommunityError(
        error instanceof TransactionReceiptNotFoundError
          ? "web2_activation_transaction_pending"
          : "web2_activation_directory_unavailable",
        503,
      );
    }
    insist(
      receipt.status === "success",
      "web2_activation_transaction_reverted",
      409,
    );
    const profile = parseWeb2ProfileDocument(draft.deployment.directoryProfile);
    const read = await readWeb2Community(
      chain.client,
      profile,
      {
        now: chain.now,
        maxSafeBlockAgeSeconds: chain.maxSafeBlockAgeSeconds,
      },
      chain.send,
      chain.cache,
    );
    insist(
      read.eligibility.status === "available",
      "web2_activation_directory_unavailable",
      503,
    );
    insist(
      read.blockNumber >= receipt.blockNumber,
      "web2_activation_safe_block_pending",
      503,
    );
    const rev1 = read.history[0];
    insist(
      rev1 &&
        canonical(rev1) === canonical(draft.configuration) &&
        rev1.configurationRevision === 1 &&
        rev1.learningRecords === zeroAddress &&
        read.config.configurationRevision === 2 &&
        read.config.communityId === draft.configuration.communityId &&
        read.config.controller === draft.configuration.controller &&
        read.config.publisher === draft.configuration.publisher &&
        read.config.operatorPayments === draft.configuration.operatorPayments &&
        read.config.app.origin === draft.origin &&
        read.config.postsContract === draft.configuration.postsContract &&
        read.config.learningRecords.toLowerCase() ===
          saved.learningRecords.toLowerCase() &&
        hashJson(read.config) === saved.configurationSha256,
      "web2_activation_configuration_mismatch",
      409,
    );
    const [learningAdmitted, danceAdmitted, ownerCtx, safeBlock] =
      await Promise.all([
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
        chain.client.getBlock({ blockNumber: read.blockNumber }),
      ]);
    insist(
      safeBlock.hash === read.blockHash &&
        chain.now() >= safeBlock.timestamp &&
        chain.now() - safeBlock.timestamp <= chain.maxSafeBlockAgeSeconds,
      "web2_activation_safe_block_reorganized",
      503,
    );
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
  }

  const UNSETTLED_ACTIVATION_CODES = new Set([
    "web2_activation_transaction_pending",
    "web2_activation_safe_block_pending",
  ]);

  async function tryVerifyConfirmedOnChain(
    saved: Web2ActivationSidecar,
    draft: LinuxWeb2Draft,
    txHash: Hex,
  ): Promise<boolean> {
    try {
      await verifyConfirmedOnChain(saved, draft, txHash);
      return true;
    } catch (error) {
      if (
        error instanceof CommunityError &&
        UNSETTLED_ACTIVATION_CODES.has(error.code)
      ) {
        return false;
      }
      throw error;
    }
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
        insist(
          journal.value.communityId === targets.communityId &&
            journal.value.learningRecords === targets.learningRecords &&
            journal.value.danceVerdicts === targets.danceVerdicts,
          "web2_activation_sidecar_changed",
          409,
        );
        checkedCommunityActivationBatch(
          journal.value.batch,
          draft.configuration.controller,
        );
        return;
      }
      const profile = parseWeb2ProfileDocument(draft.deployment.directoryProfile);
      const read = await readWeb2Community(
        chain.client,
        profile,
        {
          now: chain.now,
          maxSafeBlockAgeSeconds: chain.maxSafeBlockAgeSeconds,
        },
        chain.send,
        chain.cache,
      );
      insist(
        read.eligibility.status === "available",
        "web2_activation_directory_unavailable",
        503,
      );
      insist(
        read.config.configurationRevision === 1 &&
          canonical(read.config) === canonical(draft.configuration),
        "web2_activation_rev1_required",
        409,
      );
      const safeBlock = await chain.client.getBlock({
        blockNumber: read.blockNumber,
      });
      insist(
        safeBlock.hash === read.blockHash &&
          chain.now() >= safeBlock.timestamp &&
          chain.now() - safeBlock.timestamp <= chain.maxSafeBlockAgeSeconds,
        "web2_activation_safe_block_reorganized",
        503,
      );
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
      insist(
        lrCode &&
          lrCode !== "0x" &&
          dvCode &&
          dvCode !== "0x" &&
          (lrCommunityId as Hex).toLowerCase() === targets.communityId &&
          (dvCommunityId as Hex).toLowerCase() === targets.communityId &&
          (dvLearning as Address).toLowerCase() === targets.learningRecords,
        "web2_activation_contracts_not_deployed",
        409,
      );
      const { sidecar, rev2Bytes } = await web2ActivationProposal(
        draft, targets, Number(safeBlock.timestamp),
      );
      await input.pinConfiguration({
        operationId: hashJson({
          schema: "pirate.web2-activation-rev2-pin/1",
          communityId: targets.communityId,
          sha256: sidecar.configurationSha256,
        }),
        uri: sidecar.configurationUri,
        bytes: rev2Bytes,
        sha256: sidecar.configurationSha256,
      });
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
      let current = saved;
      if (saved.transactionHash === null || !saved.activationPending) {
        current = {
          ...saved,
          transactionHash: txHash,
          activationPending: true,
        };
        await journal.save(current);
      }
      if (!(await tryVerifyConfirmedOnChain(current, draft, txHash))) return;
      const confirmed: Web2ActivationSidecar = {
        ...current,
        transactionHash: txHash,
        confirmedOnChain: true,
        activationPending: true,
      };
      await journal.save(confirmed);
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
      return;
    }

    if (action === "activation-reconcile") {
      exact(body, []);
      if (saved.live) return;
      insist(saved.transactionHash, "web2_activation_transaction_required", 409);
      if (!(await tryVerifyConfirmedOnChain(saved, draft, saved.transactionHash))) {
        if (!saved.activationPending) {
          await journal.save({
            ...saved,
            activationPending: true,
          });
        }
        return;
      }
      const confirmed: Web2ActivationSidecar = {
        ...saved,
        confirmedOnChain: true,
        activationPending: true,
      };
      await journal.save(confirmed);
      await input.checkActivationAdmission?.();
      const activationDigest = await host.activate(
        {
          configurationRevision: confirmed.configurationRevision,
          configurationUri: confirmed.configurationUri,
          configurationSha256: confirmed.configurationSha256,
          activationTransactionHash: saved.transactionHash,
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
      return;
    }

    insist(false, "unknown_web2_action", 404);
  }

  return {
    snapshot,
    act,
  };
}
