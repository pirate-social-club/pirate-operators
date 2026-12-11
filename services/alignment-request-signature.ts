// Who signed a forced-alignment request. A community's controller may be a
// plain wallet or a smart account, whose signatures are 609 to 737 bytes and
// mean something only to the account's own code.
import { recoverMessageAddress, type Address, type Hex } from "viem";
import { verifyAccountTypedData } from "../packages/community/account-signature-verifier.ts";
import {
  canonical,
  CommunityError,
  insist,
} from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { OwnerVerification } from "../packages/community/owner-authorization-verifier.ts";
import type { AlignmentRequest } from "./karaoke-song.ts";

/** The text a plain wallet signs. */
export const alignmentRequestMessage = (request: AlignmentRequest) =>
  canonical(request);

/** The same request as typed data, which any account can sign. */
export const alignmentRequestTypedData = (
  request: AlignmentRequest,
  config: Pick<CommunityConfig, "chainId" | "directory" | "controller">,
) => ({
  domain: {
    name: "Pirate Song Alignment",
    version: "1",
    chainId: config.chainId,
    verifyingContract: config.directory as Address,
  },
  primaryType: "SongAlignmentRequest" as const,
  types: {
    SongAlignmentRequest: [
      { name: "schema", type: "string" },
      { name: "controller", type: "address" },
      { name: "communityId", type: "bytes32" },
      { name: "postId", type: "bytes32" },
      { name: "lyricsRevision", type: "uint64" },
      { name: "lyricsSha256", type: "bytes32" },
      { name: "vocalSha256", type: "bytes32" },
      { name: "expiresAt", type: "uint64" },
    ],
  },
  message: {
    schema: request.schema,
    controller: config.controller as Address,
    communityId: request.communityId,
    postId: request.postId,
    lyricsRevision: BigInt(request.lyricsRevision),
    lyricsSha256: request.lyricsSha256,
    vocalSha256: request.vocalSha256,
    expiresAt: BigInt(request.expiresAt),
  },
});

export const alignmentSignature = (value: unknown): Hex => {
  insist(
    typeof value === "string" &&
      /^0x(?:[0-9a-fA-F]{2}){1,16384}(?![\s\S])/.test(value),
    "invalid_alignment_signature",
    403,
  );
  return value as Hex;
};

async function signedByKey(
  request: AlignmentRequest,
  signature: Hex,
  controller: string,
) {
  if (signature.length !== 132) return false;
  const signer = await recoverMessageAddress({
    message: alignmentRequestMessage(request),
    signature,
  }).catch(() => null);
  return signer?.toLowerCase() === controller;
}

/**
 * Only the community controller, the publishing owner, buys an alignment.
 *
 * Without chain verification a recovered key must be the controller. With it,
 * the controller's own code decides at a fresh safe block: a recovered key is
 * believed only for an account that has no code there, so the key behind a
 * smart or delegated account cannot overrule what that account refuses.
 */
export async function verifyAlignmentSignature(
  request: AlignmentRequest,
  signature: Hex,
  config: CommunityConfig,
  verification?: OwnerVerification,
) {
  const recovered = await signedByKey(request, signature, config.controller);
  if (!verification) {
    insist(recovered, "untrusted_alignment_controller", 403);
    return;
  }
  const v = verification,
    controller = config.controller as Address;
  try {
    insist(
      (await v.client.getChainId()) === config.chainId,
      "alignment_signature_verification_unavailable",
      503,
    );
    const safe = await v.client.getBlock({ blockTag: "safe" });
    const fresh = () => {
      const now = v.now();
      insist(
        Number.isSafeInteger(now) &&
          safe.timestamp <= BigInt(now) &&
          BigInt(now) - safe.timestamp <= v.maxSafeBlockAgeSeconds,
        "alignment_signature_safe_view_unavailable",
        503,
      );
    };
    insist(
      safe.number !== null && safe.hash !== null,
      "alignment_signature_safe_view_unavailable",
      503,
    );
    fresh();
    const code = recovered
      ? await v.client.getCode({
          address: controller,
          blockNumber: safe.number,
        })
      : undefined;
    const valid =
      (recovered && (!code || code === "0x")) ||
      (await verifyAccountTypedData(v.client, {
        data: alignmentRequestTypedData(request, config),
        address: controller,
        signature,
        blockNumber: safe.number,
      }));
    insist(
      (await v.client.getBlock({ blockNumber: safe.number })).hash ===
        safe.hash,
      "alignment_signature_chain_reorganized",
      503,
    );
    insist(
      canonical(await v.currentConfiguration()) === canonical(config),
      "alignment_controller_changed",
      403,
    );
    fresh();
    insist(valid, "untrusted_alignment_controller", 403);
  } catch (error) {
    if (error instanceof CommunityError) throw error;
    throw new CommunityError(
      "alignment_signature_verification_unavailable",
      503,
    );
  }
}
