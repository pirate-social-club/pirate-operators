import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeEventLog,
  TransactionReceiptNotFoundError,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import {
  bytes32,
  canonical,
  exact,
  hashJson,
  object,
} from "../../packages/community/common.ts";
import { address, ipfsUri } from "../../packages/community/manifest-core.ts";
import { validateWeb2Configuration } from "../../packages/community/web2-config-manifest.ts";
import {
  directoryV3Abi,
  parseWeb2ProfileDocument,
} from "../../packages/community/web2-directory.ts";
import { MAX_OWNER_CONTEXT_EXPIRES_AT_SECONDS } from "../../packages/community/web2-private-practice-activation.ts";
import type { LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import { danceVerdictsAbi } from "../../packages/dance-chain/v2/abi.ts";
import { learningResultsV5Abi } from "../../packages/protocol/generated/learning-results-v5.ts";
import { readPrivateText } from "./installed-records.ts";
import {
  initialRegistrationFor,
  ownWeb2ChainAuthority,
  pendingWeb2Activation,
  readWeb2InstallationDirectory,
  type Web2ChainAuthority,
  type Web2PrivatePracticeRevisionBinding,
} from "./web2-profile-authority.ts";
import {
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "./web2-private-practice-release.ts";

const MAX_SIDECAR_BYTES = 256 * 1024;

export interface VerifiedPendingPrivatePracticeActivation {
  configurationRevision: 2;
  configurationUri: string;
  configurationSha256: Hex;
  activationTransactionHash: Hex;
  learningRecords: Address;
  danceVerdicts?: Address;
  danceOwnerContextExpiresAtSeconds?: number;
  revisionBinding: Web2PrivatePracticeRevisionBinding;
}

/** Narrow restart-recovery verifier for the window after Approval 4 confirmed
 * revision 2 on chain and persisted web2-activation-sidecar.json, but before
 * web2-private-practice-activation.json was written. The browser may never have
 * reported the transaction, or the reported one failed or never landed while
 * another one did the same; then the chain names it. Fails closed (returns
 * null) on any mismatch, missing proof, or present signed activation file. */
export async function readConfirmedPendingPrivatePracticeActivation(input: {
  wizardDirectory: string;
  privatePracticeActivationFile: string;
  privatePracticeTemplate: Web2PrivatePracticePolicySelection;
  draft: LinuxWeb2Draft;
  chain: Web2ChainAuthority;
  firstActivation?: boolean;
}): Promise<VerifiedPendingPrivatePracticeActivation | null> {
  // Never bypass an existing signed activation file.
  try {
    const existing = await readPrivateText(input.privatePracticeActivationFile);
    if (existing.length > 0) return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }

  const sidecarPath = join(input.wizardDirectory, "web2-activation-sidecar.json");
  let rawSidecar: string;
  try {
    const meta = await lstat(sidecarPath);
    if (
      !meta.isFile() ||
      meta.isSymbolicLink() ||
      meta.nlink !== 1 ||
      meta.uid !== process.getuid!() ||
      Boolean(meta.mode & 0o077) ||
      meta.size > MAX_SIDECAR_BYTES
    ) {
      return null;
    }
    rawSidecar = await readFile(sidecarPath, "utf8");
  } catch {
    return null;
  }

  try {
    const parsed = object(JSON.parse(rawSidecar));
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
    if (
      parsed.schema !== "pirate.web2-activation-sidecar/1" ||
      parsed.configurationRevision !== 2 ||
      typeof parsed.confirmedOnChain !== "boolean" ||
      (parsed.activationPending !== true && parsed.transactionHash !== null) ||
      parsed.live !== false ||
      typeof parsed.validFromSeconds !== "number" ||
      !Number.isSafeInteger(parsed.validFromSeconds) ||
      parsed.validFromSeconds <= 0 ||
      typeof parsed.expiresAtSeconds !== "number" ||
      !Number.isSafeInteger(parsed.expiresAtSeconds) ||
      parsed.expiresAtSeconds <= parsed.validFromSeconds ||
      parsed.expiresAtSeconds > MAX_OWNER_CONTEXT_EXPIRES_AT_SECONDS
    ) {
      return null;
    }
    const communityId = bytes32(parsed.communityId);
    const configurationUri = ipfsUri(parsed.configurationUri);
    const configurationSha256 = bytes32(parsed.configurationSha256);
    const learningRecords = address(parsed.learningRecords);
    const danceVerdicts = address(parsed.danceVerdicts);
    bytes32(parsed.commandId);
    bytes32(parsed.commandHash);
    const requestDigest = bytes32(parsed.requestDigest);
    if (hashJson(parsed.batch) !== requestDigest) return null;

    const revisionBinding = web2PrivatePracticeRevisionBinding(
      input.privatePracticeTemplate,
    );
    const expectedLearning = revisionBinding.learningContract.toLowerCase() as Address;
    if (
      communityId !== input.draft.enrollment.communityId.toLowerCase() ||
      learningRecords !== expectedLearning
    ) {
      return null;
    }
    const danceTemplate = input.privatePracticeTemplate.dance;
    if (danceTemplate) {
      if (
        danceVerdicts !== danceTemplate.source.domain.verifier.toLowerCase() ||
        danceTemplate.source.domain.communityId.toLowerCase() !== communityId ||
        danceTemplate.source.pin.learningRecords.toLowerCase() !== expectedLearning
      ) {
        return null;
      }
    }

    const chain = ownWeb2ChainAuthority(input.chain);
    const profile = parseWeb2ProfileDocument(
      input.draft.deployment.directoryProfile,
    );
    const expectedRev2 = validateWeb2Configuration(
      {
        ...structuredClone(input.draft.configuration),
        configurationRevision: 2,
        learningRecords: expectedLearning,
      },
      profile,
    );
    if (hashJson(expectedRev2) !== configurationSha256) return null;

    // An approval that was not reported, or whose reported transaction failed
    // or is unknown, counts only as the current revision of this directory. In
    // place of a reported one it must be safe. Every check below then holds for
    // it as for a reported one.
    const reported = parsed.transactionHash === null ? null : bytes32(parsed.transactionHash);
    let receipt = reported && await chain.client.getTransactionReceipt({ hash: reported }).catch((error) => {
      if (error instanceof TransactionReceiptNotFoundError) return null;
      throw error;
    });
    let cachedRegistration:
      | Promise<{ transactionHash: Hex; blockNumber: bigint; blockHash: Hex } | undefined>
      | undefined;
    const registrationFor = () =>
      (cachedRegistration ??= initialRegistrationFor(chain.client, input.draft));
    if (receipt?.status !== "success") {
      const latestFallback = !reported && (chain.initialSetup || input.firstActivation === true);
      const current = await readWeb2InstallationDirectory(
        { ...chain, initialSetup: latestFallback },
        profile,
        latestFallback ? await registrationFor() : undefined,
      );
      if (current.config.configurationRevision !== 2) return null;
      receipt = await chain.client.getTransactionReceipt({ hash: current.configurationEvidence.log.transactionHash });
      if (receipt.status !== "success") return null;
    }
    const txHash = bytes32(receipt.transactionHash.toLowerCase());

    let matchedConfigEvent = false;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== profile.directory) continue;
      try {
        const decoded = decodeEventLog({
          abi: directoryV3Abi,
          eventName: "ConfigurationPublished",
          data: log.data,
          topics: log.topics,
          strict: true,
        });
        if (
          decoded.args.communityId.toLowerCase() === communityId &&
          decoded.args.revision === 2n &&
          decoded.args.controller.toLowerCase() ===
            input.draft.configuration.controller.toLowerCase() &&
          decoded.args.publisher.toLowerCase() ===
            input.draft.configuration.publisher.toLowerCase() &&
          decoded.args.operatorPayments.toLowerCase() ===
            input.draft.configuration.operatorPayments.toLowerCase() &&
          decoded.args.learningRecords.toLowerCase() === expectedLearning &&
          decoded.args.sha256Digest.toLowerCase() === configurationSha256 &&
          decoded.args.uri === configurationUri
        ) {
          matchedConfigEvent = true;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!matchedConfigEvent) return null;

    const included = chain.initialSetup || Boolean(input.firstActivation &&
      await pendingWeb2Activation(chain.client, txHash));
    const read = await readWeb2InstallationDirectory(
      { ...chain, initialSetup: included },
      profile,
      included ? await registrationFor() : undefined,
    );
    if (
      read.eligibility.status !== "available" ||
      read.blockNumber < receipt.blockNumber ||
      read.configurationEvidence.log.transactionHash.toLowerCase() !== txHash ||
      read.configurationEvidence.log.blockHash.toLowerCase() !==
        receipt.blockHash.toLowerCase()
    ) {
      return null;
    }
    const rev1 = read.history[0];
    if (
      !rev1 ||
      rev1.configurationRevision !== 1 ||
      rev1.learningRecords !== zeroAddress ||
      canonical(rev1) !== canonical(input.draft.configuration) ||
      canonical(read.config) !== canonical(expectedRev2) ||
      hashJson(read.config) !== configurationSha256
    ) {
      return null;
    }

    const learningAdmitted = await chain.client.readContract({
      address: expectedLearning,
      abi: learningResultsV5Abi,
      functionName: "isAdmitted",
      blockNumber: read.blockNumber,
    });
    if (Boolean(learningAdmitted) !== true) return null;

    if (danceTemplate) {
      const [danceAdmitted, ownerCtx] = await Promise.all([
        chain.client.readContract({
          address: danceVerdicts,
          abi: danceVerdictsAbi,
          functionName: "isAdmitted",
          blockNumber: read.blockNumber,
        }),
        chain.client.readContract({
          address: danceVerdicts,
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
      if (
        Boolean(danceAdmitted) !== true ||
        epoch !== 1n ||
        configurationRevision !== 2n ||
        controller.toLowerCase() !==
          input.draft.configuration.controller.toLowerCase() ||
        wallet.toLowerCase() !==
          input.draft.configuration.controller.toLowerCase() ||
        validFromSeconds !== BigInt(parsed.validFromSeconds) ||
        expiresAtSeconds !== BigInt(parsed.expiresAtSeconds)
      ) {
        return null;
      }
    }

    const safeBlock = await chain.client.getBlock({
      blockNumber: read.blockNumber,
    });
    if (
      safeBlock.hash !== read.blockHash ||
      chain.now() < safeBlock.timestamp ||
      chain.now() - safeBlock.timestamp > chain.maxSafeBlockAgeSeconds
    ) {
      return null;
    }

    return {
      configurationRevision: 2,
      configurationUri,
      configurationSha256,
      activationTransactionHash: txHash,
      learningRecords: expectedLearning,
      ...(danceTemplate
        ? {
            danceVerdicts,
            danceOwnerContextExpiresAtSeconds: parsed.expiresAtSeconds,
          }
        : {}),
      revisionBinding,
    };
  } catch {
    return null;
  }
}
