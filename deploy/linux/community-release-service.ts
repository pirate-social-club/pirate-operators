import {
  canonical,
  CommunityError,
  hashJson,
  insist,
} from "../../packages/community/common.ts";
import { catalogOwner } from "../../packages/community/owner-policy.ts";
import { requireAuthorizedOwner } from "../../packages/community/owner-authorization.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import {
  canonicalCommunityClient,
  type CanonicalClientInputs,
} from "../../packages/recognition/canonical-transport.ts";
import {
  publishingAttachment,
  requireGrantObservation,
} from "./web2-publishing-attachment.ts";
import type {
  Web2PublishingAttachment,
  ManagedOwnerGrantPort,
} from "./web2-operator-inputs.ts";
import type { Web2CommunityDeploymentProfile } from "../../services/community-deployment-profile.ts";
import type { CommunityPinExecutor } from "./community-publication-pins.ts";

export interface CommunityReleaseInputs {
  installationId: string;
  deployment: Web2CommunityDeploymentProfile;
  /** Must read the attachment authenticated by the installed host generation. */
  currentAttachment(): Promise<Web2PublishingAttachment>;
  managedGrant: Pick<ManagedOwnerGrantPort, "reconcile">;
  currentConfiguration(): Promise<CommunityConfig>;
  source: Pick<CanonicalClientInputs, "signer" | "chain" | "transport">;
  pins: CommunityPinExecutor;
}

/** Private workerd service binding. Signed requests name a job and role only.
 * The sealed source, grant and publisher are selected by the installed host. */
export function communityReleaseService(input: CommunityReleaseInputs) {
  const d = input.deployment;
  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      insist(
        request.method === "POST" &&
          url.origin === d.origin &&
          !url.search &&
          ["/v1/owner-releases/pin", "/v1/owner-releases/pin/status"].includes(
            url.pathname,
          ),
        "not_found",
        404,
      );
      const attachment = publishingAttachment(await input.currentAttachment());
      const { selection } = attachment,
        { scope, grant } = selection;
      insist(
        catalogOwner(scope.policy) &&
          scope.hostInstallationId === input.installationId &&
          scope.deploymentDigest === hashJson(d) &&
          scope.origin === d.origin &&
          scope.installationId === d.directoryProfile.installationId &&
          scope.communityId === d.directoryProfile.communityId &&
          scope.publisher === input.source.signer.address.toLowerCase(),
        "community_pin_installation_changed",
        403,
      );
      const currentConfiguration = async () => {
        const config = await input.currentConfiguration();
        insist(
          config.schema === "pirate.community-config/4" &&
            config.communityId === scope.communityId &&
            config.installationId === scope.installationId &&
            config.directory === d.directoryProfile.directory &&
            config.communityKey === d.directoryProfile.communityKey &&
            config.publisher === scope.publisher &&
            config.controller === scope.controller &&
            config.chainId === scope.chainId &&
            config.postsContract === scope.postsContract &&
            config.app.origin === scope.origin &&
            canonical(config.policies.admission) === canonical(scope.policy),
          "community_pin_configuration_changed",
          403,
        );
        return config;
      };
      const beforePurchase = async () => {
        const observation = requireGrantObservation(
          await input.managedGrant.reconcile(selection.selectionDigest),
          selection,
        );
        insist(
          observation.state === "attached" &&
            (await input.currentAttachment()).digest === attachment.digest,
          "community_pin_grant_inactive",
          403,
        );
        await requireAuthorizedOwner(
          attachment.authorization,
          await currentConfiguration(),
          grant.ownerWallet,
          undefined,
          input.source.chain.ownerVerification,
        );
      };
      const source = canonicalCommunityClient({
        ...input.source,
        currentConfiguration,
        source: "community-pinner",
      });
      return await input.pins.release(
        request,
        {
          origin: d.origin,
          ownerGrant: grant,
          currentConfiguration,
          pairings: [
            {
              schema: "pirate.managed-pairing/2",
              enabled: true,
              chainId: 6343,
              communityId: scope.communityId,
              communityKey: d.directoryProfile.communityKey,
              installationId: scope.installationId,
              directory: d.directoryProfile.directory,
              controller: scope.controller,
              communityOrigin: d.origin,
              serviceOrigin: d.origin,
              budgetPeriod: String(grant.validFrom),
              requestCap: grant.limits.pinAdds,
            },
          ],
          catalog: {
            canonical: async () => source,
            recognition: async () => source,
          },
        },
        beforePurchase,
      );
    } catch (error) {
      return Response.json(
        {
          error:
            error instanceof CommunityError
              ? error.code
              : "community_release_unavailable",
        },
        {
          status: error instanceof CommunityError ? error.status : 503,
          headers: { "cache-control": "no-store" },
        },
      );
    }
  };
}
