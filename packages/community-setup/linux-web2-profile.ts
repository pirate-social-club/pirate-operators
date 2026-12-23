import type { StateWriterConflict } from "./state-writer-conflicts.ts";
import { communityImagesFrom, type CommunityImages } from "./community-images.ts";
import type { Hex } from "viem";
import { canonical, exact, insist, object, text } from "../community/common.ts";
import { httpsOrigin, ipfsUri } from "../community/manifest-core.ts";
import { sharedBytes32 } from "../community/shared-identity.ts";
import {
  parseWeb2ProfileDocument,
  web2ProfileDocument,
} from "../community/web2-directory.ts";
import {
  validateWeb2Configuration,
  type Web2CommunityConfig,
} from "../community/web2-config-manifest.ts";
import {
  enrollmentDocument,
  parseEnrollment,
  signature,
} from "../community/hosted-enrollment.ts";
import type { Web2InstallationPlanCommitment } from "../community/web2-installation-commitment.ts";
import type { Web2InstallationReadbackBinding } from "../community/web2-installation-readback.ts";
import {
  isWeb2Deployment,
  validateCommunityDeploymentProfile,
  type Web2CommunityDeploymentProfile,
} from "../../services/community-deployment-profile.ts";

/** Public PR60 status. No private invite, signature or signed raw transaction. */
export interface HostedEnrollmentStatus {
  schema: "pirate.hosted-enrollment-status/1";
  enrollmentId: Hex;
  communityId: Hex;
  installationId: Hex;
  profile: ReturnType<typeof web2ProfileDocument>;
  configurationUri: string;
  operations: Array<{
    kind: "registration" | "topup";
    state: "planned" | "signed" | "dispatched" | "consumed" | "reverted";
    transactionHash: Hex | null;
    receipt: unknown;
  }>;
}

export interface LinuxWeb2Draft {
  schema: "pirate.linux-web2-draft/1";
  name: string;
  images?: CommunityImages;
  origin: string;
  deployment: Web2CommunityDeploymentProfile;
  enrollment: HostedEnrollmentStatus;
  configuration: Web2CommunityConfig;
  /** Controller-authorized enrollment evidence for pre-registration installation.
   * Carries the full enrollment document and the controller's signature over its
   * typed data. Absent on the original chain-first flow; required when no
   * registration operation is consumed yet. Never grants authority by itself. */
  authorization?: {
    enrollment: unknown;
    controllerSignature: Hex;
  };
}
/** A pending operation can locate the original registration. A reverted
 * operation or a partial receipt must never be promoted by recovery. */
export function recoverableWeb2Registration(draft: LinuxWeb2Draft) {
  return draft.authorization !== undefined && draft.enrollment.operations.every(
    (op) => op.kind !== "registration" ||
      (op.state !== "consumed" && op.state !== "reverted" && op.receipt === null),
  );
}
export interface LinuxWeb2PlanSelection {
  planId: string;
  planDigest: string;
}
export interface LinuxWeb2PlanSummary extends LinuxWeb2PlanSelection {
  installationId: string;
  binding: Web2InstallationReadbackBinding;
  summary: {
    communityId: Hex;
    origin: string;
    name: string;
    controller: string;
    publisher: string;
    /** Null while installation precedes registration; exact registration
     * transaction hash once the original operation is consumed. */
    registrationTransaction: Hex | null;
    verifiedListing: false;
    namesEnabled: false;
    learningEnabled: false;
    danceEnabled: false;
  };
}
export interface LinuxWeb2Observation extends LinuxWeb2PlanSelection {
  installationId: string;
  state: "prepared" | "starting" | "running" | "unavailable";
  /** An unavailable observation is not a license to recreate resources. */
  reason?: string;
}
export interface LinuxWeb2Successor {
  policyDigest: string;
  binding: Web2InstallationReadbackBinding;
}
export interface LinuxWeb2Reselection extends LinuxWeb2Successor {
  previousPlanDigest: string;
  previousGeneration: number;
  registrationTransaction: Hex;
}
export interface LinuxWeb2Installation {
  /** Only the bootstrap owner can inspect the unbound target after retirement. */
  checkReselection?(
    draft: LinuxWeb2Draft,
    prior: LinuxWeb2PlanSummary,
    commitment: Web2InstallationPlanCommitment,
  ): Promise<LinuxWeb2Successor>;
  /** Read-only: containers outside this installation that can write to its
   * storage. Installation refuses them, so ask before the owner approves. */
  stateWriterConflicts?(): Promise<StateWriterConflict[]>;
  /** Validate approval against the exact signed host plan before the Wizard retains it. */
  checkRegisteredApproval?(selection: LinuxWeb2PlanSelection, commitment: Web2InstallationPlanCommitment): Promise<void>;
  prepare(value: unknown, reselection?: LinuxWeb2Reselection): Promise<LinuxWeb2PlanSummary>;
  apply(selection: LinuxWeb2PlanSelection): Promise<LinuxWeb2Observation>;
  /** Read-only check before a new managed grant attach on an already-installed
   * community: verifies enough host admission remains to restart and verify. */
  checkPublishingActivation?(selection: LinuxWeb2PlanSelection): Promise<void>;
  /** Restart a running installed service so it loads a newly written publishing
   * activation and verify /api/capabilities over the local HTTPS ingress. */
  activatePublishing?(
    selection: LinuxWeb2PlanSelection,
    activationDigest: string,
  ): Promise<LinuxWeb2Observation>;
  /** Read-only check before a post-enrollment private-practice activation restart. */
  checkPrivatePracticeActivation?(selection: LinuxWeb2PlanSelection): Promise<void>;
  /** Restart a running installed service so it loads a newly written
   * web2-private-practice-activation.json (moving rev 1 -> rev 2) and verify
   * Study, Karaoke, Dance capabilities and /health readback. */
  activatePrivatePractice?(
    selection: LinuxWeb2PlanSelection,
    activationDigest: string,
  ): Promise<LinuxWeb2Observation & { restartElapsedMs?: number }>;
  status(selection: LinuxWeb2PlanSelection): Promise<LinuxWeb2Observation>;
  /** Whether this process now serves the signed Handshake redirect. Undefined
   * until the public ingress has started. This says nothing about DNS. */
  handshakeRedirectServed?(): boolean | undefined;
  close(): Promise<void>;
}

export function hostedEnrollmentStatusFrom(
  value: unknown,
): HostedEnrollmentStatus {
  const row = object(value);
  exact(row, [
    "schema",
    "enrollmentId",
    "communityId",
    "installationId",
    "profile",
    "configurationUri",
    "operations",
  ]);
  insist(
    row.schema === "pirate.hosted-enrollment-status/1",
    "hosted_status_schema",
  );
  const profile = web2ProfileDocument(parseWeb2ProfileDocument(row.profile));
  insist(
    row.communityId === profile.communityId &&
      row.installationId === profile.installationId,
    "hosted_status_identity_changed",
  );
  insist(
    Array.isArray(row.operations) && row.operations.length <= 3,
    "hosted_status_operations",
  );
  const operations = row.operations.map(
    (value): HostedEnrollmentStatus["operations"][number] => {
      const op = object(value);
      exact(op, ["kind", "state", "transactionHash", "receipt"]);
      insist(
        op.kind === "registration" || op.kind === "topup",
        "hosted_status_operation_kind",
      );
      insist(
        op.state === "planned" ||
          op.state === "signed" ||
          op.state === "dispatched" ||
          op.state === "consumed" ||
          op.state === "reverted",
        "hosted_status_operation_state",
      );
      return {
        kind: op.kind,
        state: op.state,
        transactionHash:
          op.transactionHash === null
            ? null
            : sharedBytes32(op.transactionHash),
        receipt: structuredClone(op.receipt),
      };
    },
  );
  // A valid status before dispatch may have no operation yet. Installation,
  // below, has the stronger consumed-original requirement.
  insist(
    operations.filter((op) => op.kind === "registration").length <= 1,
    "ambiguous_registration",
  );
  return {
    schema: row.schema,
    enrollmentId: sharedBytes32(row.enrollmentId),
    communityId: profile.communityId,
    installationId: profile.installationId,
    profile,
    configurationUri: ipfsUri(row.configurationUri),
    operations,
  };
}

/** Closed owned values, before any await. This decoder grants no authority. */
export function linuxWeb2DraftFrom(value: unknown): LinuxWeb2Draft {
  const row = object(structuredClone(value));
  const keys = [
    "schema",
    "name",
    "origin",
    "deployment",
    "enrollment",
    "configuration",
  ];
  if (Object.hasOwn(row, "images")) keys.push("images");
  if (Object.hasOwn(row, "authorization")) keys.push("authorization");
  exact(row, keys);
  insist(
    row.schema === "pirate.linux-web2-draft/1",
    "explicit_web2_installation_required",
  );
  const deployment = validateCommunityDeploymentProfile(row.deployment);
  insist(isWeb2Deployment(deployment), "web2_deployment_required");
  const enrollment = hostedEnrollmentStatusFrom(row.enrollment);
  insist(
    canonical(enrollment.profile) === canonical(deployment.directoryProfile),
    "enrollment_deployment_changed",
  );
  const configuration = validateWeb2Configuration(
    row.configuration,
    parseWeb2ProfileDocument(enrollment.profile),
  );
  const origin = httpsOrigin(row.origin),
    name = text(row.name, 63);
  insist(
    name === configuration.app.label &&
      name === deployment.name &&
      origin === configuration.app.origin &&
      origin === deployment.origin &&
      configuration.postsContract === deployment.posts.address,
    "web2_configuration_selection_changed",
  );
  insist(
    configuration.learningRecords ===
      "0x0000000000000000000000000000000000000000",
    "first_song_learning_disabled",
  );
  let authorization: LinuxWeb2Draft["authorization"];
  if (Object.hasOwn(row, "authorization")) {
    const proof = object(row.authorization);
    exact(proof, ["enrollment", "controllerSignature"]);
    const document = parseEnrollment(proof.enrollment);
    insist(
      document.id === enrollment.enrollmentId,
      "enrollment_deployment_changed",
    );
    authorization = {
      enrollment: enrollmentDocument(document),
      controllerSignature: signature(proof.controllerSignature),
    };
  }
  return {
    schema: row.schema,
    name,
    ...(Object.hasOwn(row, "images") ? { images: communityImagesFrom(row.images) } : {}),
    origin,
    deployment,
    enrollment,
    configuration,
    ...(authorization ? { authorization } : {}),
  };
}
