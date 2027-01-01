/** Bounded one-time test ETH publisher top-up after safe registration.
 * Strictly NOT a generic faucet:
 * - Requires a settled, verified community in `communities` and `installation_admissions`.
 * - Enforces publisher-only top-up (`controllerInitialWei === 0`, bounded `publisherInitialWei > 0`).
 * - Retains controller and publisher EIP-712 `HostedEnrollment` proofs and live on-chain role checks.
 * - Enforces durable one-time uniqueness per community, enrollment, installation, and publisher
 *   via `publisher_topups` alongside `hosted_operations`, global/community/recipient budgets,
 *   and safe-view reconciliation.
 * - Stays disarmed (503) when `funder` cannot sign (no `HOSTED_FUNDER_PRIVATE_KEY`). */
import { insist } from "../packages/community/common.ts";
import { wei, type Enrollment } from "../packages/community/hosted-enrollment.ts";
import type { HostedRuntime } from "../packages/community/hosted-topup-chain.ts";
import { createHostedFundingService } from "../services/hosted-community-funding.ts";
import { CENTRAL_MAX_PUBLISHER_TOPUP_WEI, selectedNetwork } from "./network.ts";

export interface PublisherTopupOptions {
  network?: string;
  maxPublisherInitialWei?: bigint;
}

export function createPublisherTopup(
  input: HostedRuntime,
  communities: D1Database,
  options?: PublisherTopupOptions,
) {
  const network = selectedNetwork(options?.network ?? "testnet");
  const maxWei = options?.maxPublisherInitialWei ?? CENTRAL_MAX_PUBLISHER_TOPUP_WEI;
  insist(input.policy.deployment.chainId === network.chainId, "central_network_disabled", 503);
  insist(communities && typeof communities.prepare === "function", "central_communities_unavailable", 503);
  insist(maxWei > 0n && maxWei <= CENTRAL_MAX_PUBLISHER_TOPUP_WEI, "central_topup_cap_invalid", 503);

  const runtime: HostedRuntime = {
    ...input,
    openPublisherTopup: true,
    async authorizeOpenTopup(e: Enrollment) {
      const amount = wei(input.policy.publisherInitialWei);
      insist(
        wei(input.policy.controllerInitialWei) === 0n &&
          amount > 0n &&
          amount <= maxWei &&
          e.plan.config.publisher !== e.plan.config.controller,
        "central_topup_policy_invalid",
        409,
      );
      const { communityId, installationId } = e.plan.profile;
      const publisher = e.plan.config.publisher;
      const community = await communities
        .prepare("SELECT enrollment_id, installation_id FROM communities WHERE community_id=?")
        .bind(communityId)
        .first<{ enrollment_id: string; installation_id: string }>();
      insist(
        community?.enrollment_id === e.id && community.installation_id === installationId,
        "central_registration_pending",
        409,
      );
      const admission = await communities
        .prepare("SELECT community_id, installation_id FROM installation_admissions WHERE enrollment_id=?")
        .bind(e.id)
        .first<{ community_id: string; installation_id: string }>();
      insist(
        admission?.community_id === communityId && admission.installation_id === installationId,
        "central_admission_missing",
        409,
      );
      // Do not consume the one-time slot when the funder signer is disarmed.
      await input.funder.assertCanSign?.();
      const operationId = `${e.id}:topup:${publisher}`;
      await communities
        .prepare(
          `INSERT INTO publisher_topups
            (community_id, enrollment_id, installation_id, publisher, operation_id, amount_wei)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .bind(communityId, e.id, installationId, publisher, operationId, String(amount))
        .run();
      const saved = await communities
        .prepare(
          `SELECT 1 FROM publisher_topups
           WHERE community_id=? AND enrollment_id=? AND installation_id=?
             AND publisher=? AND operation_id=? AND amount_wei=?`,
        )
        .bind(communityId, e.id, installationId, publisher, operationId, String(amount))
        .first();
      insist(saved, "publisher_topup_already_claimed", 409);
    },
  };

  return createHostedFundingService(runtime);
}
