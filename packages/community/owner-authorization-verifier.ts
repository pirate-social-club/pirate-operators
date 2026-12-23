import type { PublicClient } from "viem";
import { verifyAccountTypedData } from "./account-signature-verifier.ts";
import { canonical, CommunityError, hashJson, insist } from "./common.ts";
import type { CommunityConfig } from "./config-manifest.ts";
import {
  ownerAuthorizationTypedData,
  type SignedOwnerAuthorization,
} from "./owner-authorization-typed-data.ts";
import type { SharedSafeView } from "./safe-view.ts";

export interface OwnerVerification {
  client: PublicClient;
  currentConfiguration(): Promise<CommunityConfig>;
  now(): number;
  maxSafeBlockAgeSeconds: bigint;
  /** Only the first Wizard attachment can use canonical inclusion. */
  setup?: boolean;
  /** The same proof for callers that only plan or report. It may rest on a safe
   * block a few seconds old. Whatever sends, pins, reserves or pays never asks
   * for it, and without it those callers are live as well. */
  planning?: OwnerVerification & { view: SharedSafeView };
  /** Only `planning` carries this. */
  view?: SharedSafeView;
}
/** Named at every place that rests on the shared view, so all can be listed. */
export const forPlanning = (verification: OwnerVerification | undefined) =>
  verification?.planning ?? verification;
/** Trusted caller selects the client and current authority. Provider exceptions
 * remain unavailable. Wrapped/account verification never uses address recovery. */
export async function verifyOwnerTypedAuthorization(
  record: SignedOwnerAuthorization,
  config: CommunityConfig,
  verification?: OwnerVerification,
) {
  insist(verification, "owner_authorization_verification_unavailable", 503);
  const { view } = verification;
  if (!view) return prove(record, config, verification);
  insist(!verification.setup, "owner_authorization_verification_unavailable", 503);
  const scope = {
    communityId: config.communityId,
    configuration: hashJson(config),
    endpoint: view.endpoint,
  };
  return view.views.read(verification.client, scope, (client) =>
    prove(record, config, { ...verification, client }),
  );
}
async function prove(
  record: SignedOwnerAuthorization,
  config: CommunityConfig,
  v: OwnerVerification,
) {
  try {
    // Asked together, judged in the order they were asked before.
    const [chain, head] = await Promise.allSettled([
      v.client.getChainId(),
      v.client.getBlock({ blockTag: v.setup ? "latest" : "safe" }),
    ]);
    if (chain.status === "rejected") throw chain.reason;
    insist(
      chain.value === config.chainId,
      "owner_authorization_verification_unavailable",
      503,
    );
    if (head.status === "rejected") throw head.reason;
    const safe = head.value;
    function fresh() {
      const now = v.now();
      insist(
        Number.isSafeInteger(now) &&
          v.maxSafeBlockAgeSeconds >= 0n &&
          safe.timestamp <= BigInt(now) &&
          BigInt(now) - safe.timestamp <= v.maxSafeBlockAgeSeconds,
        "owner_authorization_safe_view_unavailable",
        503,
      );
    }
    insist(
      safe.number !== null && safe.hash !== null,
      "owner_authorization_safe_view_unavailable",
      503,
    );
    fresh();
    // Only a proof that plans asks beside the signature. Before an effect the
    // configuration stays the last look, after everything else has answered.
    const early = v.view && v.currentConfiguration();
    early?.catch(() => {});
    const valid = await verifyAccountTypedData(v.client,{
      data:ownerAuthorizationTypedData(record.authorization, config),
      address: config.controller as `0x${string}`,
      signature: record.signature,
      blockNumber: safe.number,
    });
    insist(
      (await v.client.getBlock({ blockNumber: safe.number })).hash ===
        safe.hash,
      "owner_authorization_chain_reorganized",
      503,
    );
    insist(
      canonical(await (early ?? v.currentConfiguration())) === canonical(config),
      "owner_authorization_authority_changed",
      403,
    );
    fresh();
    insist(valid, "untrusted_owner_authorization_signer", 403);
    // Cryptographic/current identity verification is also required when
    // authenticating an immutable original after its paid window has closed.
    // NEW effects separately call requireAuthorizedOwner after their awaits.
  } catch (error) {
    if (error instanceof CommunityError) throw error;
    throw new CommunityError(
      "owner_authorization_verification_unavailable",
      503,
    );
  }
}
