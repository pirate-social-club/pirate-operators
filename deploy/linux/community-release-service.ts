import type { Address } from "viem";
import { VIDEO_HELD_PATH, VIDEO_PIN_PATH } from "../../packages/community-media/video-pin.ts";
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
import { FILES_LOST_PATH } from "../../packages/community/lost-files.ts";
import { OWNER_PIN_REMOVE_PATH } from "../../packages/release/artifacts.ts";
import type { ManagedPairing } from "../../packages/moderation/pairing.ts";
import type { Web2CommunityDeploymentProfile } from "../../services/community-deployment-profile.ts";
import type { CommunityPinExecutor } from "./community-publication-pins.ts";

export interface CommunityPinTimingEvent {
  event: "community_pin_timing";
  action: "release_pin" | "release_pin_status";
  outcome: "ok" | "absent" | "pending" | "error";
  status: number;
  elapsedMs: number;
  attachmentMs: number;
  releaseMs: number;
  beforePurchaseMs: number;
  configReads: number;
  configReadMs: number;
  canonicalCalls: number;
  canonicalCallMs: number;
  code?: string;
}

export interface CommunityReleaseInputs {
  installationId: string;
  deployment: Web2CommunityDeploymentProfile;
  /** Must read the attachment authenticated by the installed host generation. */
  currentAttachment(): Promise<Web2PublishingAttachment>;
  managedGrant: Pick<ManagedOwnerGrantPort, "reconcile">;
  currentConfiguration(): Promise<CommunityConfig>;
  source: Pick<CanonicalClientInputs, "signer" | "chain" | "transport">;
  pins: CommunityPinExecutor;
  /** Optional sink for allowlisted non-secret per-request timing diagnostics. */
  onTiming?: (event: CommunityPinTimingEvent) => void;
}

/** Private workerd service binding. Signed requests name a job and role only.
 * The sealed source, grant and publisher are selected by the installed host. */
export function communityReleaseService(input: CommunityReleaseInputs) {
  const d = input.deployment;
  return async (request: Request): Promise<Response> => {
    const startedAt = Date.now();
    let action: CommunityPinTimingEvent["action"] = "release_pin";
    let attachmentMs = 0;
    let releaseMs = 0;
    let beforePurchaseMs = 0;
    let configReads = 0;
    let configReadMs = 0;
    let canonicalCalls = 0;
    let canonicalCallMs = 0;
    const emitTiming = (
      outcome: CommunityPinTimingEvent["outcome"],
      status: number,
      code?: string,
    ) => {
      const event: CommunityPinTimingEvent = {
        event: "community_pin_timing",
        action,
        outcome,
        status,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        attachmentMs,
        releaseMs,
        beforePurchaseMs,
        configReads,
        configReadMs,
        canonicalCalls,
        canonicalCallMs,
        ...(code ? { code } : {}),
      };
      try {
        input.onTiming?.(event);
        // The host service's unit keeps standard error only.
        console.error(JSON.stringify(event));
      } catch {
        /* Diagnostics never alter release outcomes. */
      }
    };
    try {
      const url = new URL(request.url);
      insist(
        request.method === "POST" &&
          url.origin === d.origin &&
          !url.search &&
          [
            VIDEO_PIN_PATH,
            VIDEO_HELD_PATH,
            "/v1/owner-releases/pin",
            "/v1/owner-releases/pin/status",
            OWNER_PIN_REMOVE_PATH,
            FILES_LOST_PATH,
          ].includes(url.pathname),
        "not_found",
        404,
      );
      action =
        url.pathname === "/v1/owner-releases/pin/status"
          ? "release_pin_status"
          : "release_pin";
      // It changes nothing, costs nothing and tells only the publisher's own key
      // whether a file is there. So it reads nothing from the chain, which can
      // take longer than the site waits for this answer.
      if (url.pathname === VIDEO_HELD_PATH)
        return await input.pins.held(request, {
          communityId: d.directoryProfile.communityId,
          postsContract: d.posts.address.toLowerCase() as Address,
          publisher: input.source.signer.address,
          app: { origin: d.origin },
        });
      const attachmentStarted = Date.now();
      const attachment = publishingAttachment(await input.currentAttachment());
      attachmentMs += Date.now() - attachmentStarted;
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
      const readFreshConfiguration = async () => {
        const t0 = Date.now();
        configReads++;
        try {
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
        } finally {
          configReadMs += Date.now() - t0;
        }
      };
      // One live opening config snapshot for this request. beforePurchase proves
      // live authority again directly before an add, and closing non-confirmed
      // responses re-read it.
      const openingConfig = await readFreshConfiguration();
      const scopedConfiguration = async () => openingConfig;
      let serviceConfigCalls = 0;
      const serviceCurrentConfiguration = async () =>
        ++serviceConfigCalls === 1 ? openingConfig : readFreshConfiguration();
      const requireUnchangedConfiguration = async () => {
        const live = await readFreshConfiguration();
        insist(
          canonical(live) === canonical(openingConfig),
          "community_authority_changed",
          403,
        );
        return live;
      };
      const scopedOwnerVerification = input.source.chain.ownerVerification
        ? {
            ...input.source.chain.ownerVerification,
            currentConfiguration: scopedConfiguration,
          }
        : undefined;
      let beforePurchaseCompleted = false;
      const beforePurchase = async () => {
        const t0 = Date.now();
        try {
          const freshAttachmentStarted = Date.now();
          const [rawObservation, freshAttachment] = await Promise.all([
            input.managedGrant.reconcile(selection.selectionDigest),
            input.currentAttachment(),
          ]);
          attachmentMs += Date.now() - freshAttachmentStarted;
          const observation = requireGrantObservation(rawObservation, selection);
          insist(
            observation.state === "attached" &&
              freshAttachment.digest === attachment.digest,
            "community_pin_grant_inactive",
            403,
          );
          // The one proof this add rests on: the controller's signature, then
          // a full Directory read as the last remote call before the add.
          let directoryRead = false;
          await requireAuthorizedOwner(
            attachment.authorization,
            openingConfig,
            grant.ownerWallet,
            undefined,
            input.source.chain.ownerVerification && {
              ...input.source.chain.ownerVerification,
              currentConfiguration: async () => {
                const live = await requireUnchangedConfiguration();
                directoryRead = true;
                return live;
              },
            },
          );
          insist(directoryRead, "community_authority_unproved", 503);
          beforePurchaseCompleted = true;
        } finally {
          beforePurchaseMs += Date.now() - t0;
        }
      };
      const checkClosingConfiguration = requireUnchangedConfiguration;
      if (url.pathname === VIDEO_PIN_PATH) {
        const response = await input.pins.video(
          request,
          openingConfig,
          grant,
          beforePurchase,
        );
        // Match Song pins. A confirmed, freshly authorized purchase has
        // already committed. Never conceal its receipt behind a later drift.
        if (response.status !== 200 || !beforePurchaseCompleted)
          await checkClosingConfiguration();
        return response;
      }
      const pairings: ManagedPairing[] = [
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
      ];
      if (url.pathname === OWNER_PIN_REMOVE_PATH || url.pathname === FILES_LOST_PATH) {
        const response = await input.pins[url.pathname === FILES_LOST_PATH ? "lost" : "remove"](request, {
          origin: d.origin,
          ownerGrant: grant,
          pairings,
          currentConfiguration: scopedConfiguration,
        });
        await checkClosingConfiguration();
        return response;
      }
      const baseTransport = input.source.transport;
      const timedCanonicalTransport = async (canonicalRequest: Request) => {
        const t0 = Date.now();
        canonicalCalls++;
        try {
          return await (baseTransport
            ? baseTransport(canonicalRequest)
            : fetch(canonicalRequest));
        } finally {
          canonicalCallMs += Date.now() - t0;
        }
      };
      const source = canonicalCommunityClient({
        ...input.source,
        chain: {
          ...input.source.chain,
          ownerVerification: scopedOwnerVerification,
        },
        transport: timedCanonicalTransport,
        currentConfiguration: scopedConfiguration,
        source: "community-pinner",
      });
      const releaseStarted = Date.now();
      const response = await input.pins.release(
        request,
        {
          origin: d.origin,
          ownerGrant: grant,
          currentConfiguration: serviceCurrentConfiguration,
          pairings,
          catalog: {
            canonical: async () => source,
            recognition: async () => source,
          },
        },
        beforePurchase,
      );
      releaseMs = Date.now() - releaseStarted;
      // Bracket non-confirmed responses (absent reconcile or pending) and
      // already-confirmed journal replies that did not complete beforePurchase
      // with a live closing authority check without hiding a freshly committed pin.
      if (
        response.status === 404 ||
        response.status === 202 ||
        (response.status === 200 && !beforePurchaseCompleted)
      ) {
        await checkClosingConfiguration();
      }
      let outcome: CommunityPinTimingEvent["outcome"] = "error";
      let code: string | undefined;
      if (response.status === 200) outcome = "ok";
      else if (response.status === 404) outcome = "absent";
      else if (response.status === 202) outcome = "pending";
      else {
        try {
          const parsed = (await response.clone().json()) as { error?: unknown };
          if (typeof parsed.error === "string") code = parsed.error;
        } catch {
          /* ignore non-JSON error bodies */
        }
      }
      emitTiming(outcome, response.status, code);
      return response;
    } catch (error) {
      const code =
        error instanceof CommunityError
          ? error.code
          : "community_release_unavailable";
      const status = error instanceof CommunityError ? error.status : 503;
      emitTiming("error", status, code);
      return Response.json(
        { error: code },
        {
          status,
          headers: { "cache-control": "no-store" },
        },
      );
    }
  };
}
