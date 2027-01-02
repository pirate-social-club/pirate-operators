import { openPrimaryRecheck, readPrimaryRecheck, type PrimaryRecheckView } from "./web2-primary-recheck.ts";
import {
  acceptPrimaryApproval, primaryAdmission, primaryApprovalSaved, primaryIdentity, primaryRecheckFile, primarySequence,
  requireCanonicalTrust, type PrimaryIdentity, type PrimaryRefusal,
} from "../../../deploy/linux/primary-admission.ts";
import { inspectCommunityIngress, type PublicIngress } from "../../../deploy/linux/public-ingress.ts";
import { requireRedirectName } from "../../../deploy/linux/shared-ingress.ts";
import { supportsOrdinarySignIn } from "../../../packages/community/ordinary-sign-in.ts";
import type { RenewalConsentView } from "./web2-renewal-consent.ts";
import {
  OPERATOR_SIGNING_MANIFEST_PATH,
  OPERATOR_SIGNING_MANIFEST_SCHEMA,
  SUPPORTED_SIGNING_PURPOSES,
  parseOperatorSigningManifest,
} from "../../../packages/community-setup/operator-signing-preflight.ts";
import { loopbackSigningOpener } from "../src/web2-moss-window.ts";
import { communityIdentityFrom, type CommunityIdentity } from "../../../packages/community-setup/community-images.ts";
import {
  hostedOriginSetup,
  ownHostedOriginPorts,
  type CommunityAddress,
  type HostedOriginPorts,
} from "./web2-hosted-origin.ts";
import { canReselectInstallation, reselectRegisteredPlan } from "./web2-installation-reselection.ts";
import {
  approvalRenewable,
  enrollmentStep,
  registrationOf,
  registrationUnconfirmed,
  withRenewedApproval,
  type EnrollmentStep,
} from "./web2-enrollment.ts";
import {
  assertWeb2InstallActionAllowed,
  assertWeb2RegistrationActionAllowed,
  canRedisplaySavedInstallPlan,
  isRenewableApprovalFailure,
  resolveInstallObservationTransition,
  resolveRegistrationStatusTransition,
} from "./web2-recovery-machine.ts";
import {
  createWeb2PublishingSetup,
  prepareWeb2WizardRegistration,
  type Web2PublishingInputs,
  type Web2PublishingView,
} from "./web2-publishing-setup.ts";
import { createBackgroundRead, createRegistrationSettlement } from "./web2-settlement.ts";
import { requireWeb2ActivationCommunity } from "./web2-activation-community.ts";
import {
  createWeb2ActivationSetup,
  type Web2ActivationHostPort,
  type Web2ActivationView,
} from "./web2-activation-setup.ts";
import type { BackupCopy, PostRoom } from "../../../packages/community-media/room.ts";
import { createPostingWallet, type WaitingSongs, type Web2PostingWalletView } from "./web2-posting-wallet.ts";
import {
  createWeb2StorageSetup,
  type Web2MediaStorageView,
  type Web2StorageOutcome,
} from "./web2-storage-setup.ts";
import {
  createWeb2SpeechSetup,
  type Web2SpeechCredentialView,
  type Web2SpeechOutcome,
} from "./web2-speech-setup.ts";
import type {
  Web2TelegramBotView,
  Web2TelegramOutcome,
  Web2TelegramSetup,
} from "./web2-telegram-setup.ts";
import type {
  Web2EnsMirrorOutcome,
  Web2EnsMirrorSelection,
  Web2EnsMirrorSetup,
  Web2EnsMirrorView,
} from "./web2-ens-mirror.ts";
import type {
  Web2HandshakeCheckResult,
  Web2HandshakeOutcome,
  Web2HandshakeRecords,
  Web2HandshakeView,
} from "./web2-handshake-records.ts";
import {
  checkHandshakeRecords,
  validateHandshakeResolver,
  type HandshakeDnsResolver,
} from "./web2-handshake-check.ts";
import type { CommunityMediaStorage } from "../../../deploy/linux/community-media-storage.ts";
import type { CollectorChange } from "../../../deploy/linux/web2-collector-revocation.ts";
import type { Web2ConfigurationPins } from "../../../deploy/linux/web2-configuration-pins.ts";
import type { CommunitySpeechCredential } from "../../../deploy/linux/community-speech-credential.ts";
import type {
  DnsView,
  Web2DnsSetup,
} from "./web2-dns-setup.ts";
import type { PublisherProofSigner } from "../../../deploy/linux/web2-operator-inputs.ts";
import { ownerOnly } from "../../../packages/community/owner-policy.ts";
import type { OwnerBudgetGrant } from "../../../packages/release/owner-grant.ts";
import {
  createWeb2Journal,
  noPrimaryEffects,
  requireSavedWeb2Selection,
  selectionClearable,
  web2Wire as wire,
  type PrimaryChoice,
  type PrimaryDraft,
  type SelectionInput,
  type Phase,
} from "./web2-journal.ts";
import type { D1Database as HostedD1Database } from "@cloudflare/workers-types";
// The existing hosted engine uses the D1 type globally. Import only that type;
// do not replace this Node/browser project's Request and Response contracts.
declare global {
  interface D1Database extends HostedD1Database {}
}
import { isAddress, type Hex } from "viem";
import {
  bytes32,
  canonical,
  CommunityError,
  exact,
  hashJson,
  hashText,
  insist,
  integer,
  object,
  publicId,
  text,
} from "../../../packages/community/common.ts";
import { directoryInstanceId } from "../../../packages/community/shared-identity.ts";
import { directoryV3Abi } from "../../../packages/community/web2-directory.ts";
import {
  address,
  httpsOrigin,
} from "../../../packages/community/manifest-core.ts";
import type { Web2CommunityConfig } from "../../../packages/community/web2-config-manifest.ts";
import {
  ownPolicy,
  parsePlan,
  planDocument,
  signature,
  type HostedPolicy,
} from "../../../packages/community/hosted-enrollment.ts";
import { initialRecipients } from "../../../packages/community/hosted-topup-chain.ts";
import { parseEnrollment } from "../../../packages/community/hosted-enrollment.ts";
import { createHostedEnrollmentClient } from "../../../packages/community-setup/hosted-enrollment-client.ts";
import {
  installationPlanCommitmentTypedData,
  parseInstallationPlanCommitment,
  unsignedInstallationPlanCommitment,
} from "../../../packages/community/web2-installation-commitment.ts";
import {
  type HostedEnrollmentStatus,
  type LinuxWeb2Installation,
  type LinuxWeb2Observation,
  type LinuxWeb2PlanSummary,
} from "../../../packages/community-setup/linux-web2-profile.ts";
import { STATE_WRITER_CODE } from "../../../packages/community-setup/state-writer-conflicts.ts";
import type { Web2CommunityDeploymentProfile } from "../../../services/community-deployment-profile.ts";

/** How often the Wizard offers a lost activation again on its own. */
const MAX_ACTIVATION_RESENDS = 6;

/** Actions that lead to, or accept, the owner's enrollment and installation approvals. */
const OWNER_APPROVAL_ACTIONS = [
  "prepare",
  "resume-prepare",
  "authorize",
  "approval-renew",
  "redeem",
  "installation-prepare",
  "install",
];
/** An unsigned approval with less time than this is not offered. */
const APPROVAL_HOLD_SECONDS = 900;
function inputAddress(value: unknown, role: "controller" | "publisher") {
  insist(
    typeof value === "string" &&
      isAddress(value.trim(), { strict: true }) &&
      value.trim().toLowerCase() !== `0x${"0".repeat(40)}`,
    `web2_${role}_address_invalid`,
  );
  return address(value.trim().toLowerCase());
}
function selectionRoles(body: Record<string, unknown>) {
  return {
    controller: inputAddress(body.controller, "controller"),
    publisher: inputAddress(body.publisher, "publisher"),
  };
}

// A partial primary choice must never fall through to a different origin.
function hasPrimaryChoice(action: string, value: unknown) {
  return value !== null && typeof value === "object" && (
    Object.hasOwn(value, "hostnameMode") ||
    ((action === "prepare" || action === "resume-prepare") && Object.hasOwn(value, "hostname"))
  );
}

function primaryOrigin(body: Record<string, unknown>) {
  insist(body.hostnameMode === "hns-primary", "hns_primary_selection_invalid");
  try {
    // Primary and redirect ingress use the same strict two-label name rules.
    const hostname = requireRedirectName(body.hostname);
    return { hostname, origin: httpsOrigin("https://" + hostname) };
  } catch {
    throw new CommunityError("hns_primary_selection_invalid");
  }
}

function matchesPrimaryDns(dns: DnsView | undefined, hostname: string) {
  return (dns?.serverHostname == null || dns.serverHostname === hostname) &&
    (dns?.selection == null || dns.selection.hostname === hostname) &&
    (dns?.verifiedHostname == null || dns.verifiedHostname === hostname);
}

export interface Web2WizardView {
  schema: "pirate.web2-wizard-view/1";
  revision: number;
  phase: Phase;
  busy: boolean;
  /** This server came back from a copy of a lost server. */
  returned?: true;
  /** Whether the signed policy has votes and comments, for the first approval. */
  comments?: boolean;
  signingOrigin:string|null;
  serverPublisher: {
    address: `0x${string}`;
    custodyBindingDigest: `0x${string}`;
  } | null;
  publishing: Web2PublishingView;
  /** Whether the operator has delivered publishing to this host. For display
   * only: preparing publishing still makes every check. */
  publishingDelivery?: "waiting" | "ready" | "refused";
  /** Terminal refusal code when first-grant / publishing delivery was refused. */
  publishingDeliveryRefusal?: string;
  /** The delivered limits and dates, until publishing has been prepared. Nothing
   * is accepted by reading them. The page compares them with the prepared ones. */
  publishingTerms?: OwnerBudgetGrant;
  /** Optional post-enrollment Study, Karaoke, and Dance activation state.
   * Null when the host policy has no privatePracticeTemplate. */
  activation: Web2ActivationView | null;
  notice: string;
  policy: {
    chainId: number;
    serviceOrigin: string;
    admissionPolicy: { version: string; sha256: string };
    controllerInitialWei: string;
    publisherInitialWei: string;
  };
  selection:
    | null
    | (SelectionInput & {
        communityId: Hex;
        installationId: Hex;
        configurationUri: string;
        memberOrigins?: string[];
      });
  challenge: unknown | null;
  approvalBlock?: "web2_signed_home_required" | "web2_storage_check_required" | "web2_speech_check_required";
  enrollment: HostedEnrollmentStatus | null;
  enrollmentStep: EnrollmentStep;
  /** Whether the registrar can register now, from the first approval until a
   * registration is sent. A service that cannot be read is closed. One without
   * this check, or with another form of it, is outdated and must be upgraded.
   * Absent where setup does not need the registrar. */
  registrationService?: "open" | "closed" | "outdated";
  controllerAuthorized: boolean;
  /** The last approval expired, and the one in `challenge` replaces it. */
  approvalExpired: boolean;
  /** Too little time is left to offer the first approval. It is renewed once
   * `at` (Unix seconds) has passed, which is when it becomes `due`. */
  approvalRenewal?: { at: number; due: boolean };
  /** A first registration attempt ended without an acknowledgement and no
   * registration is recorded. Only registration-status (read-only) or an
   * explicit redeem may follow; nothing redeems on its own. */
  registrationRetryRequired: boolean;
  /** An approved install was sent and the host has not been seen running
   * since: its apply may or may not have taken effect. Only a read-only
   * installation-observe or an explicit install may follow. */
  installationUnconfirmed: boolean;
  fundingAvailable: boolean;
  fundingAuthorized: boolean;
  recipients: Array<{ address: Hex; value: string }>;
  installationAvailable: boolean;
  /** This host can name other containers that use the community's storage, so
   * a reloaded page must check before it shows a saved approval. */
  stateWritersChecked?: true;
  installationReselectionAvailable?: boolean;
  installPlan: LinuxWeb2PlanSummary | null;
  installationApproved: boolean;
  installationChallenge: unknown | null;
  observation: LinuxWeb2Observation | null;
  /** Secret-free community media credential state. Null only where no vault
   * is configured at all; otherwise the exact committed generation state,
   * with the durable provider observation kept visibly separate. */
  mediaStorage: Web2MediaStorageView | null;
  /** Whether the host's authenticated feature selection needs community speech
   * (ElevenLabs). Missing or unresolved fails closed (required). */
  speechRequired?: boolean;
  /** Secret-free community ElevenLabs speech credential state. Null when no
   * speech vault is configured on this host, or when speech is not required
   * and no speech key is saved. */
  speechCredential: Web2SpeechCredentialView | null;
  /** Secret-free community Telegram bot state. Null when no Telegram setup
   * adapter is configured on this host. */
  telegram: Web2TelegramBotView | null;
  /** Who pays the network fees of posts. Present once publishing is live. */
  postingWallet?: Web2PostingWalletView;
  /** Direct verified publisher balance shortfall observed before a paid step. */
  publisherFundingShortfall?: {
    address: Hex;
    chainId: number;
    minimumWei: string;
    balanceWei: string;
  };
  /** Room on this server for new posts. Present once publishing is live. */
  postRoom?: PostRoom;
  /** When the last complete backup copy left this server. Present once publishing is live. */
  backupCopy?: BackupCopy;
  /** Community-owned DNS verification state. Control proof and routing
   * observation are deliberately separate facts; null only where no DNS
   * module is configured. */
  dns: DnsView | null;
  /** The host's selection only. It supplies no proof of control. */
  primaryChoice?: PrimaryChoice;
  primaryDraftStage?: "edit" | "saved";
  /** The expected community answered on the local member route. */
  primaryReady?: boolean;
  primaryApproval?: PrimaryRefusal;
  primaryRecheck?: PrimaryRecheckView;
  primaryDeliveryFailed?: boolean;
  /** Optional additive ENS listener mirror state for verified ordinary Web2
   * communities. Null when no signed ENS mirror admission is configured. */
  ensMirror: Web2EnsMirrorView | null;
  /** The signed policy names an ENS admission that this server cannot use. */
  ensMirrorDown?: true;
  /** The Handshake name of the signed policy. Null when it has none, absent
   * where the community uses a hosted address. */
  handshake?: Web2HandshakeView | null;
  identity?: CommunityIdentity;
  /** A retained choice can still be awaiting allocation. Only selection.origin
   * is the authenticated application origin. */
  communityAddress: CommunityAddress | null;
  /** The only wallet this server accepts, when its services file names one. */
  requiredController?: Hex;
  /** Nothing is signed yet, so the owner can still choose another wallet. */
  walletChangeAvailable: boolean;
  supportedCommunityAddresses: CommunityAddress["kind"][];
}
/** What an action reply adds to the view: storage, speech and Telegram
 * actions carry their typed outcome alongside the composed snapshot, so the
 * browser never casts. */
export type Web2ActionView = Web2WizardView & {
  renewalConsent?: RenewalConsentView;
  renewalRetry?: { retryDigest: Hex };
  outcome?:
    | Web2StorageOutcome
    | Web2SpeechOutcome
    | Web2TelegramOutcome
    | Web2EnsMirrorOutcome
    | Web2HandshakeOutcome;
};
export interface Web2SetupInputs {
  /** Always a boolean on the installed service. Standalone adapters have no signed host. */
  serviceHomeMatched?: boolean;
  policy: HostedPolicy;
  /** The controller in the host's services file. No other wallet is accepted. */
  controller?: string;
  /** Exact public HTTPS helper origin, from authenticated host configuration. */
  signingOrigin?:string;
  /** Optional pinned helper closure digest when supplied by signed host inputs.
   * When absent, no Wizard closure pin exists and J9 verifies the release. */
  signingClosureSha256?: string;
  /** Optional transport override for read-only signing-origin preflight probes. */
  signingPreflightTransport?: typeof fetch;
  /** Optional read-only preflight probe for the configured signing origin. */
  checkSigningOrigin?: (input: { signingOrigin: string; openerOrigin: string }) => Promise<void>;
  publisherProof?: PublisherProofSigner;
  publishing?: Web2PublishingInputs;
  /** Read-only: the limits and dates the operator delivered, or "waiting". It
   * throws for a delivery that cannot be authenticated. */
  publishingDelivery?(): Promise<"waiting" | OwnerBudgetGrant>;
  /** Optional CSPRNG pre-assigned community key from the signed host policy. */
  preassignedCommunityKey?: Hex;
  /** Optional exact pages to show for approval when preparing a verified name. */
  memberOrigins?: string[];
  /** Optional on-chain check refusing an already-registered pre-assigned ID. */
  checkCommunityUnregistered?(communityId: Hex): Promise<void>;
  /** Optional post-enrollment rev-2 Study, Karaoke, and Dance activation port. */
  activation?: Web2ActivationHostPort;
  notice: string;
  /** Actual shared deployment inputs, before any community exists. No dummy ID. */
  deployment: Omit<
    Web2CommunityDeploymentProfile,
    "schema" | "name" | "origin" | "planId" | "directoryProfile"
  >;
  configuration: {
    operatorPayments: Web2CommunityConfig["operatorPayments"];
    signingKeyId: string;
    policies: Web2CommunityConfig["policies"];
  };
  /** Real selected content transport. The deterministic URI is fixed before this effect. */
  pinConfiguration(input: {
    operationId: Hex;
    uri: string;
    bytes: Uint8Array;
    sha256: Hex;
  }): Promise<void>;
  /** Optional durable pin store hooks so a replacement key becomes active only
   * after every configuration file is confirmed in its bucket, and missing files
   * under a first/returned key surface as needing attention. */
  configurationPins?: Pick<
    Web2ConfigurationPins,
    "stageWithToken" | "commitGeneration" | "isConfirmedAt" | "journal"
  >;
  installation?: LinuxWeb2Installation;
  /** Ends the collector's session before something it relies on changes. */
  collectorChange?: CollectorChange;
  /** Community-owned media credential custody, constructed by the bootstrap
   * with the real key channel. Absent only where no vault exists. */
  mediaStorage?: CommunityMediaStorage;
  /** Whether the host's authenticated feature selection needs community speech
   * (ElevenLabs). Omitted or unresolved fails closed (required); only an
   * explicit `false` without speech-consuming activation skips speech. */
  speechRequired?: boolean;
  /** Community-owned ElevenLabs speech key custody for Study and Karaoke. */
  speechCredential?: CommunitySpeechCredential;
  /** Host speech proxy transport for reading live refusal state (/status). */
  speechService?: (request: Request) => Promise<Response>;
  /** Community-owned Telegram bot connection and 0600 secret custody. */
  telegram?: Web2TelegramSetup;
  /** Optional direct verified balance check run before a paid publishing step. */
  checkPaidStepBalance?: (input: {
    role: "publisher";
    payer: Hex;
    communityId: Hex;
    installationId: Hex;
    controller: Hex;
    publisher: Hex;
  }) => Promise<{ payer: Hex; chainId: number; minimumWei: string; balanceWei: string }>;
  /** Songs of this community that wait for funds, from the site's own tables. */
  waitingSongs?(communityId: Hex): Promise<WaitingSongs>;
  /** Room for new posts on this server's disk. */
  postRoom?(): Promise<PostRoom>;
  /** When the last complete backup copy left this server. */
  backupCopy?(): Promise<BackupCopy>;
  /** Optional additive ENS listener mirror adapter (ordinary Web2 only). */
  ensMirror?: Web2EnsMirrorSetup;
  ensMirrorDown?: boolean;
  /** Recheck the pinned page without opening publication state. */
  readMemberPageForRecovery?: Web2EnsMirrorSetup["readMemberPage"];
  /** From the signed policy, never from the browser. */
  handshake?: Web2HandshakeRecords | null;
  /** Explicitly configured Handshake-capable DNS resolver for read-only zone checks. */
  handshakeResolver?: HandshakeDnsResolver;
  dns?: Web2DnsSetup;
  /** From the installation's verified binding policy. */
  primaryChoice?: Web2WizardView["primaryChoice"];
  primaryIngress?: PublicIngress;
  /** Disabled unless supplied by a private host. Never populated from HTTP.
   * The reviewed reader must verify fresh signed placement and host binding
   * independently and return the exact digest from that review. */
  primaryPlanning?: { authorizeReadback(): Promise<void> } & (
    | {
        kind: "local";
        readMemberPage?: Web2EnsMirrorSetup["readMemberPage"];
        /** Retain the independent host identity until the durable write settles. */
        beginWrite?(): Promise<() => void | Promise<void>>;
      }
    | { kind: "reviewed"; readBinding(): Promise<Hex | null> }
  );
  /** Trusted host adapters, never supplied by the paired browser. */
  hostedOrigin?: HostedOriginPorts;
  /** Trusted persistent host identity; distinct from the Directory installation ID. */
  hostInstallationId?: string;
  /** True when this server came back from a copy of a lost server. */
  returned?: boolean;
  /** Whether the signed policy has votes and comments. An upgrade cannot change it. */
  comments?: boolean;
  transport?: typeof fetch;
  clock?: () => number;
  /** Time between the reads that settle an unfunded registration. */
  settlementReadMs?: number;
}
export function isInstallationStartTimeout(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const e = error as { name?: unknown; code?: unknown; cause?: unknown };
  if (e.name === "TimeoutError") return true;
  if (e.name !== "AbortError" && e.code !== "ABORT_ERR") return false;
  let current: unknown = e.cause;
  for (
    let depth = 0;
    depth < 4 && current !== null && typeof current === "object";
    depth++
  ) {
    const c = current as { name?: unknown; cause?: unknown };
    if (c.name === "TimeoutError") return true;
    current = c.cause;
  }
  return false;
}

export async function createWeb2Setup(
  directoryInput: string,
  input: Web2SetupInputs,
) {
  const policy = ownPolicy(input.policy),
    clock = input.clock ?? (() => Math.floor(Date.now() / 1000));
  insist(policy.deployment.chainId === 6343, "wrong_application_chain");
  insist(
    hashText(input.notice) === policy.noticeSha256,
    "hosted_notice_changed",
    503,
  );
  const primaryChoice = input.primaryChoice === undefined ? undefined : {
    hostnameMode: "hns-primary" as const,
    hostname: primaryOrigin(object(input.primaryChoice)).hostname,
  };
  if (primaryChoice)
    insist(!input.hostedOrigin && !input.handshake && matchesPrimaryDns(input.dns?.snapshot(), primaryChoice.hostname),
      "web2_original_selection_changed", 409);
  if (input.installation || primaryChoice)
    insist(
      typeof input.hostInstallationId === "string" &&
        input.hostInstallationId.length > 0 &&
        input.hostInstallationId.length <= 256,
      "web2_host_identity_required",
      503,
    );
  const hostedMemberOrigins = input.memberOrigins?.slice();
  const template = structuredClone(input.deployment),
    configuration = structuredClone(input.configuration);
  exact(object(template), [
    "postingPeriod",
    "rpcUrl",
    "ipfsGateways",
    "managedOrigin",
    "posts",
    "freshness",
  ]);
  exact(object(configuration), [
    "operatorPayments",
    "signingKeyId",
    "policies",
  ]);
  const notice = input.notice;
  const preassignedCommunityKey =
    input.preassignedCommunityKey !== undefined
      ? bytes32(input.preassignedCommunityKey.toLowerCase())
      : undefined;
  // Only the checked host page supplies a primary's origins. Revision one
  // carries them for approval, with member access still off.
  const planning = input.primaryPlanning;
  if (planning?.kind === "local")
    insist(!input.installation && !input.publishing && !input.publishingDelivery && !input.activation &&
      !input.mediaStorage && !input.speechCredential && !input.speechService && !input.telegram &&
      !input.ensMirror && !input.ensMirrorDown && !input.dns && !input.signingOrigin,
      "web2_primary_local_only", 409);
  const readMemberPage = planning?.kind === "local" ? planning.readMemberPage :
    input.ensMirrorDown ? input.readMemberPageForRecovery : input.ensMirror?.readMemberPage;
  const page = await readMemberPage?.();
  const ingress = input.primaryIngress;
  if (ingress) insist(primaryChoice && ingress.tls.kind === "hns-primary" &&
    ingress.origin === "https://" + primaryChoice.hostname, "web2_original_selection_changed", 409);
  if (page || ingress?.phone || (primaryChoice && hostedMemberOrigins)) {
    insist(primaryChoice && ingress?.phone && page && preassignedCommunityKey && !hostedMemberOrigins &&
      (!input.ensMirrorDown || !input.ensMirror) && page.installationId === input.hostInstallationId &&
      page.canonicalOrigin === ingress.origin && page.generation === 2 &&
      page.expectedCommunityId === directoryInstanceId(policy.deployment.chainId, preassignedCommunityKey) &&
      ingress.tls.kind === "hns-primary" && ingress.tls.placement?.ipv4 === page.phone.ipv4 &&
      canonical(page.phone) === canonical(ingress.phone), "named_member_page_required", 409);
  }
  const primaryMemberOrigins = page?.phone.origins.slice();
  const requiredController =
    input.controller === undefined ? undefined : inputAddress(input.controller, "controller");
  const signingOrigin=input.signingOrigin === undefined ? null : httpsOrigin(input.signingOrigin);
  const handshakeResolver =
    input.handshakeResolver === undefined
      ? undefined
      : validateHandshakeResolver(input.handshakeResolver);
  const ports = ownHostedOriginPorts(input.hostedOrigin);
  const store =
    await createWeb2Journal(
      directoryInput,
      policy,
      input.hostInstallationId,
      clock,
      ports,
    );
  const { journal, checkInstallationPlan, checkObservation, enrollmentDraft } = store;
  let reopenRequired = false;
  async function guardDraft<T>(check: () => Promise<T>): Promise<T> {
    try { return await check(); }
    catch (error) {
      // Neither the action catch nor a later request may repair a refused
      // original from memory. A failed sync may also follow a rename.
      reopenRequired = true;
      throw error;
    }
  }
  const save = (next = journal) => store.savingDraft(next)
    ? guardDraft(async () => {
        if (planning?.kind !== "local" || !planning.beginWrite) return store.save(next);
        const release = await planning.beginWrite();
        try { await store.save(next); }
        finally { await release(); }
      }) : store.save(next);
  requireSavedWeb2Selection(journal, primaryChoice);
  if (journal.primaryDraft || (journal.primaryDraft === null && selectionClearable(journal)))
    insist(planning, "web2_primary_review_required", 409);
  if (planning && journal.prepared)
    insist(planning.kind === "reviewed" && journal.primaryDraft === null, "web2_primary_review_required", 409);
  if (planning && !journal.prepared) {
    insist(primaryChoice && ingress && !input.returned && preassignedCommunityKey && requiredController &&
      input.publisherProof && !input.ensMirrorDown && noPrimaryEffects(journal) &&
      (journal.primaryDraft || (planning.kind === "local" && journal.revision === 0 &&
        !journal.identity && !journal.request && !journal.plan && !journal.pending && journal.phase === "empty")),
      "web2_primary_review_required", 409);
    insist(planning.kind === "local" ? !journal.request : input.serviceHomeMatched === true,
      "web2_primary_review_required", 409);
    insist(!journal.primaryDraft || journal.primaryDraft.hostInstallationId === input.hostInstallationId,
      "web2_primary_draft_changed", 409);
    try { requireCanonicalTrust(ingress); }
    catch { throw new CommunityError("hns_primary_trust_unavailable", 503); }
  }
  // A publisher outage can preserve a selection, never create one.
  function requireExistingMemberPlan() {
    if (page && input.ensMirrorDown) insist(journal.plan, "named_member_page_required", 409);
  }
  requireExistingMemberPlan();
  const hosted = hostedOriginSetup(
    journal,
    save,
    policy,
    clock,
    ports,
    input.hostInstallationId,
    preassignedCommunityKey,
  );
  if (journal.plan && (primaryChoice || (journal.hostedOrigin && hostedMemberOrigins)))
    insist(canonical((primaryChoice ? primaryMemberOrigins : hostedMemberOrigins) ?? []) ===
      canonical(journal.plan.config.app.memberOrigins ?? []),
      "named_member_revision_unsupported", 409);
  const retainedKey = journal.plan?.profile.communityKey ?? journal.hostedOrigin?.binding.communityKey;
  if (preassignedCommunityKey !== undefined && retainedKey !== undefined) {
    insist(
      retainedKey === preassignedCommunityKey,
      "web2_preassigned_community_key_changed",
      409,
    );
  }
  // A journal written before the stored registration marker may hold
  // pending "reconcile" from a reconcile that redeemed: a running
  // installation with its approved commitment and no registration. Store it
  // as "redeem" once, so later host observations cannot reclassify it.
  if (
    journal.pending === "reconcile" &&
    journal.observation?.state === "running" &&
    journal.installationCommitment !== null &&
    !journal.enrollment?.operations.some((op) => op.kind === "registration")
  ) {
    journal.pending = "redeem";
    await save();
  }
  let primaryApproval: PrimaryRefusal | undefined, deliveryFault: PrimaryRefusal | undefined;
  let recheck: Awaited<ReturnType<typeof openPrimaryRecheck>> | undefined;
  let lastStatusQueue: typeof recheck;
  let opening: PrimaryRecheckView | undefined;
  let primaryReady = false;
  const installationReady = () => !input.returned || journal.observation?.state === "running";
  let refreshing = Promise.resolve();
  // A settlement read and a paired submission may finish together. Order
  // their local checks and writes without holding the queue over a status RPC.
  function serializePrimary(action: () => Promise<void>) {
    const next = refreshing.then(action);
    refreshing = next.catch(() => {});
    return next;
  }
  // A verified observation can precede both the first queue write and the
  // numbered archive. Keep it for this enrollment until local recovery.
  let retained: { ids: PrimaryIdentity; sequence: number; retry?: unknown } | undefined;
  async function receiveApproval(ids: PrimaryIdentity, approval: unknown) {
    insist(ingress && journal.prepared?.enrollmentId === ids.enrollmentId &&
      journal.plan?.config.communityId === ids.communityId && journal.plan.config.installationId === ids.installationId,
      "hosted_status_context_changed", 409);
    const sequence = primarySequence(ingress, ids, approval);
    insist(sequence >= (retained?.sequence ?? 0), "hns_primary_approval_older");
    try {
      // A failed open leaves no live queue. Read its bound minimum before
      // accepting either a fresh status or a deferred reply, without creating a file.
      const minimum = recheck?.minimum() ?? (await readPrimaryRecheck(ingress, journal, ids)).minimum;
      insist(sequence >= minimum, "hns_primary_approval_older");
      // Decide before the change starts. It waits for the collector, whose own
      // reads share the queue in which the approval is taken in.
      const accept = () => acceptPrimaryApproval(ingress, ids, approval);
      if (input.collectorChange && !await primaryApprovalSaved(ingress, approval))
        await input.collectorChange("primary_approval_changed", accept);
      else await accept();
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      if (reason === "hns_primary_approval_mismatch") {
        retained = { ids, sequence };
        await recheck?.mismatch(sequence, installationReady());
      } else if (reason !== "hns_primary_approval_older") {
        retained = { ids, sequence, retry: structuredClone(approval) };
      }
      throw error;
    }
    retained = undefined;
    deliveryFault = undefined;
  }
  function refreshPrimary() {
    return serializePrimary(async () => {
      if (!ingress || !journal.plan || !journal.prepared) {
        primaryApproval = undefined;
        retained = undefined;
        recheck = undefined;
        opening = undefined;
        primaryReady = false;
        return;
      }
      const { communityId, installationId } = journal.plan.config;
      const ids = { communityId, installationId, enrollmentId: journal.prepared.enrollmentId };
      if (retained && canonical(retained.ids) !== canonical(ids)) {
        retained = undefined;
        recheck = undefined;
      }
      if (retained?.retry) {
        // Retry the same signed bytes through normal intake even if the
        // next status is absent or stale. Never dispatch while unresolved.
        try { await receiveApproval(ids, retained.retry); }
        catch (error) {
          if (error instanceof Error && error.message === "hns_primary_approval_older") {
            // A recovered queue can supersede a reply held during the outage.
            retained = undefined;
            deliveryFault = "hns_primary_approval_older";
          } else deliveryFault = "hns_primary_approval_damaged";
        }
      }
      let floor = 0;
      primaryApproval = await primaryAdmission(ingress, ids, false, sequence => { floor = sequence; }) ?? undefined;
      if (primaryApproval || !installationReady()) primaryReady = false;
      if (primaryApproval) opening = undefined;
      if (!primaryApproval) {
        let queued: boolean;
        try {
          queued = Boolean(recheck || opening) || (await readPrimaryRecheck(ingress, journal, ids)).present;
        } catch {
          primaryApproval = "hns_primary_approval_unreadable";
          primaryReady = false;
          return;
        }
        retained = undefined;
        lastStatusQueue = undefined;
        const file = primaryRecheckFile(ingress);
        if (queued) deliveryFault = undefined;
        recheck = undefined;
        opening = undefined;
        // The numbered approval now survives on its own. A returned site
        // must still finish the installation before it can open.
        if (!installationReady()) {
          if (queued) await file.clear().catch(() => {});
          return;
        }
        // The identity routes can answer even while members get 503. Check
        // the member route on first approval and on every paired read, even
        // when this installation has never needed a replacement request.
        try {
          await inspectCommunityIngress(ingress, communityId, true, AbortSignal.timeout(3000));
          primaryReady = true;
        } catch {
          primaryReady = false;
          if (queued) opening = { ipv4: requireCanonicalTrust(ingress)!.ipv4, state: "opening", challenge: null };
          return;
        }
        if (queued) await file.clear().catch(() => {});
      } else if (floor && recheck?.floor === floor) {
        // Retry even before startup or when the registrar is unreachable.
        try { await recheck.flushMismatch(); }
        catch { deliveryFault = "hns_primary_approval_damaged"; }
      } else if (floor && enrollmentStep(journal) === "registered" &&
          input.serviceHomeMatched !== false && (!requiredController || requiredController === journal.request?.controller)) {
        // Save the highest signed placement even before a restored site can
        // request a replacement. Only the prompt and delivery need startup.
        try {
          recheck = await openPrimaryRecheck(ingress, journal, ids, floor, clock, input.settlementReadMs);
        } catch {
          // A failed private read must not stop the service or prompt the
          // owner for a second signature. Keep reading local state and status.
          primaryApproval = "hns_primary_approval_unreadable";
          recheck = undefined;
        }
        if (recheck && retained && !retained.retry) {
          // Persist a previously observed mismatch, but require a fresh
          // confirmation before offering a challenge or a first send.
          try { await recheck.mismatch(retained.sequence, false); }
          catch { deliveryFault = "hns_primary_approval_damaged"; }
        }
      }
    });
  }
  const replacement = () => !retained?.retry && installationReady() && primaryApproval === "hns_primary_approval_mismatch" &&
    enrollmentStep(journal) === "registered" ? recheck : undefined;
  await refreshPrimary();
  const registrar = createHostedEnrollmentClient(policy, input.transport, clock, ingress && (async (status, approval) => {
    await serializePrimary(() => receiveApproval(primaryIdentity(status), approval));
    await refreshPrimary();
  }), error => {
    const message = error instanceof Error ? error.message : "";
    deliveryFault = message === "hns_primary_approval_mismatch" || message === "hns_primary_approval_older"
      ? message : "hns_primary_approval_damaged";
    console.warn({ event: "hns_primary_delivery_refused", reason: deliveryFault });
  });
  const settlement = createRegistrationSettlement(async () => {
    insist(journal.prepared && journal.controllerSignature, "web2_prepare_required", 409);
    return registrar.status(journal.prepared, journal.controllerSignature);
  }, input.settlementReadMs, async (status) => {
    // The registrar can report the same transaction in another block until it
    // settles. Without this, the journal would keep a block that is gone.
    // The operator's revision and the signed installation draft stay the same.
    const saved = registrationOf(journal), now = registrationOf({ enrollment: status });
    if (!saved?.receipt || !now?.receipt || now.transactionHash !== saved.transactionHash ||
      (now.state === saved.state && canonical(now.receipt) === canonical(saved.receipt))) return;
    insist(!busy && !reopenRequired && journal.enrollment, "web2_revision_changed", 409);
    busy = true;
    try {
      const enrollment = { ...journal.enrollment, operations: journal.enrollment.operations.map((op) =>
        op.kind === "registration" ? now : op) };
      const saving = save({ ...journal, enrollment });
      active = saving.catch(() => {});
      await saving;
      journal.enrollment = enrollment;
    } finally {
      busy = false;
    }
  });
  const fundingEnabled = (
    enrollment: ReturnType<typeof parseEnrollment> | null,
  ) =>
    Boolean(
      enrollment &&
        (enrollment.allowanceId !== null ||
          (enrollment.inviteId === null &&
            BigInt(policy.controllerInitialWei) === 0n &&
            BigInt(policy.publisherInitialWei) > 0n &&
            enrollment.plan.config.publisher !==
              enrollment.plan.config.controller)),
    );
  const unfunded = () =>
    journal.prepared !== null &&
    !fundingEnabled(parseEnrollment(journal.prepared.enrollment));
  // A funded status keeps the flag: its page waits on it before funding.
  const observed = (status: HostedEnrollmentStatus) => unfunded() ? settlement.observe(status) : status;
  const client: typeof registrar = {
    ...registrar,
    redeem: async (...args) => observed(await registrar.redeem(...args)),
    status: async (...args) => observed(await registrar.status(...args)),
  };
  if (unfunded() && ["consumed", "reverted"].includes(registrationOf(journal)?.state ?? "")) settlement.resume();
  // Settlement can end before name verification, and funded enrollments
  // need no background settlement. Continue status reads independently.
  // Once admitted, check only local files so a later refusal resumes intake.
  let attempts = 0, reading: Promise<void> | undefined;
  async function checkPrimaryStatus() {
    await refreshPrimary();
    if (primaryApproval && journal.prepared && journal.controllerSignature) {
      const queue = replacement();
      const status = () => registrar.status(journal.prepared!, journal.controllerSignature!);
      try {
        if (queue?.pending()) {
          if (queue.unsent()) {
            // Status may replace the intent with a newer challenge or accept
            // the right placement directly. Never dispatch the old intent.
            await status();
            await refreshPrimary();
            await serializePrimary(async () => {
              if (queue === replacement()) await queue.prepareDispatch();
            });
          }
          if (queue === replacement()) await queue.deliver(registrar, status, (ids, approval) =>
            serializePrimary(async () => {
              if (queue === replacement()) await receiveApproval(ids, approval);
            }));
          await refreshPrimary();
          attempts = 0;
        } else {
          lastStatusQueue = queue;
          await status();
        }
      } finally {
        const pending = replacement();
        if (pending?.pending()) primaryWatch.schedule(pending.delay());
        else if (primaryApproval) primaryWatch.backOff(++attempts);
      }
      if (primaryApproval) return;
    }
    attempts = 0;
    primaryWatch.schedule(opening ? 1500 : undefined);
  }
  function readPrimary() {
    reading ??= checkPrimaryStatus().finally(() => { reading = undefined; });
    return reading;
  }
  function readPrimaryBriefly() {
    return Promise.race([
      readPrimary().catch(() => {}),
      new Promise(resolve => setTimeout(resolve, 1000).unref()),
    ]);
  }
  const primaryWatch = createBackgroundRead(readPrimary, input.settlementReadMs);
  const publishing = await createWeb2PublishingSetup(directoryInput, {
    hostInstallationId: input.hostInstallationId,
    publisher: input.publisherProof,
    publishing: input.publishing,
    now: clock,
    checkActivationAdmission: async () => {
      if (!journal.installPlan || !input.installation?.checkPublishingActivation) return;
      const p = journal.installPlan;
      await input.installation.checkPublishingActivation({
        planId: p.planId,
        planDigest: p.planDigest,
      });
    },
    activateRuntime: async (_attachment, activationDigest) => {
      if (!journal.installPlan || !input.installation?.activatePublishing) return;
      // The restart of the next approval loads this activation too. Until then
      // the site runs on without posting.
      const next = activation.snapshot();
      if (next && !next.live) return;
      const p = journal.installPlan;
      const observation = await input.installation.activatePublishing(
        { planId: p.planId, planDigest: p.planDigest },
        activationDigest,
      );
      checkObservation(observation, p);
      journal.observation = observation;
      if (observation.state === "running") journal.phase = "running";
    },
  });
  const activation = await createWeb2ActivationSetup(directoryInput, {
    activation: input.activation,
    pinConfiguration: input.pinConfiguration,
    now: clock,
    checkActivationAdmission: async () => {
      if (
        !journal.installPlan ||
        !input.installation?.checkPrivatePracticeActivation
      )
        return;
      const p = journal.installPlan;
      await input.installation.checkPrivatePracticeActivation({
        planId: p.planId,
        planDigest: p.planDigest,
      });
    },
    activateRuntime: async (activationDigest) => {
      if (
        !journal.installPlan ||
        !input.installation?.activatePrivatePractice
      )
        return;
      const p = journal.installPlan;
      const observation = await input.installation.activatePrivatePractice(
        { planId: p.planId, planDigest: p.planDigest },
        activationDigest,
      );
      const { restartElapsedMs, ...baseObservation } = observation;
      checkObservation(baseObservation, p);
      journal.observation = baseObservation;
      if (baseObservation.state === "running") journal.phase = "running";
      return { restartElapsedMs };
    },
  });
  // An accepted activation stays under observation until safe covers it. If
  // its block is replaced, the page returns to waiting for that transaction,
  // and the Wizard offers the same signed bytes again without the page.
  let resends = 0;
  const activationWatch = createBackgroundRead(async () => {
    const state = await activation.confirmation(enrollmentDraft());
    if (state === "confirming") {
      resends = 0;
      activationWatch.schedule();
      return;
    }
    if (state === "lost") {
      insist(!busy && !reopenRequired, "web2_revision_changed", 409);
      busy = true;
      try {
        const saving = activation.reopen();
        active = saving.catch(() => {});
        await saving;
      } finally {
        busy = false;
      }
    }
    const outcome = await activation.resend();
    if (!outcome) {
      resends = 0;
      return;
    }
    if (outcome === "sent") resends++;
    if (resends < MAX_ACTIVATION_RESENDS) activationWatch.backOff(resends);
  }, input.settlementReadMs);
  function startActivationWatch() {
    const current = activation.snapshot();
    resends = 0;
    if (current?.live || current?.pending) activationWatch.schedule();
  }
  startActivationWatch();
  const serverPublisher = input.publisherProof
    ? await input.publisherProof.selected()
    : null;
  async function buildPrimaryDraft(identity: CommunityIdentity, revision: number, installationId: Hex): Promise<PrimaryDraft> {
    insist(primaryChoice && ingress && preassignedCommunityKey && requiredController &&
      input.hostInstallationId && input.hostInstallationId !== installationId && input.publisherProof && serverPublisher &&
      ownerOnly(configuration.policies.admission) && matchesPrimaryDns(input.dns?.snapshot(), primaryChoice.hostname),
      "web2_primary_draft_changed", 409);
    const placement = requireCanonicalTrust(ingress);
    insist(placement && ingress.tls.kind === "hns-primary" && ingress.origin === "https://" + primaryChoice.hostname,
      "hns_primary_trust_unavailable", 503);
    const publisher = await input.publisherProof.selected();
    insist(canonical(publisher) === canonical(serverPublisher) && publisher.address !== requiredController,
      "web2_server_publisher_changed", 409);
    const current = await readMemberPage?.();
    insist(canonical(current ?? null) === canonical(page ?? null) &&
      canonical(current?.phone ?? null) === canonical(ingress.phone ?? null), "named_member_page_required", 409);
    const selected = { name: identity.name, origin: ingress.origin, controller: requiredController, publisher: publisher.address };
    const { plan, deployment } = await prepareWeb2WizardRegistration(
      policy, configuration, template, selected, preassignedCommunityKey, installationId, primaryMemberOrigins,
    );
    const host = { ...primaryChoice, hostInstallationId: input.hostInstallationId };
    return wire({
      ...host, revision, installationId,
      choice: {
        policyHash: journal.policyHash, identityHash: hashJson(identity),
        custodyBindingDigest: publisher.custodyBindingDigest,
        memberPageHash: current ? hashJson(current) : null, placementHash: hashJson(placement),
        request: { ...selected, ...host }, plan: planDocument(plan), deployment,
        enrollmentId: hashText("hosted-enrollment:" + plan.commitment),
      },
    });
  }
  function checkedDraft(request?: SelectionInput) {
    return guardDraft(async () => {
      const draft = journal.primaryDraft;
      insist(draft?.choice && journal.identity, "web2_primary_review_required", 409);
      await store.requireCurrentDraft();
      const rebuilt = await buildPrimaryDraft(journal.identity, draft.revision, draft.installationId);
      insist(canonical(rebuilt) === canonical(draft) &&
        (!request || canonical(request) === canonical(draft.choice.request)),
        "web2_primary_draft_changed", 409);
      await store.requireCurrentDraft();
      return draft;
    });
  }
  // A restart with the signed installation is required to leave the local step.
  let reviewed = false;
  if (journal.primaryDraft?.choice) {
    const current = await checkedDraft();
    reviewed = planning?.kind === "reviewed" && (await planning.readBinding()) === hashJson(current);
    if (journal.request) insist(reviewed, "web2_primary_review_required", 409);
  }
  const paused = () => Boolean(planning && !journal.request && !reviewed);
  async function requireReview(request?: SelectionInput) {
    insist(planning?.kind === "reviewed" && input.serviceHomeMatched === true && reviewed,
      "web2_primary_review_required", 409);
    const draft = await checkedDraft(request);
    const binding = await guardDraft(async () => {
      const current = await planning.readBinding();
      await store.requireCurrentDraft();
      return current;
    });
    if (binding !== hashJson(draft)) {
      if (!journal.request) reviewed = false;
      throw new CommunityError("web2_primary_review_required", 409);
    }
    insist(draft.choice, "web2_primary_review_required", 409);
    return draft.choice;
  }
  const storage = createWeb2StorageSetup({
    storage: input.mediaStorage ?? null,
  });
  const speech = createWeb2SpeechSetup({
    speech: input.speechCredential ?? null,
    ...(input.speechService ? { speechService: input.speechService } : {}),
  });
  // The vault is the durable record; this cache mirrors it for the synchronous
  // view. It refreshes at startup (restart recovery) and after each storage or
  // setup action so active generation and configuration confirmation stay exact.
  async function configurationDocuments(): Promise<
    Array<{ operationId: Hex; uri: string; bytes: Uint8Array; sha256: Hex }>
  > {
    if (!journal.plan) return [];
    const plan = parsePlan(journal.plan);
    const docs: Array<{ operationId: Hex; uri: string; bytes: Uint8Array; sha256: Hex }> = [
      {
        operationId: plan.commitment,
        uri: plan.uri,
        bytes: new TextEncoder().encode(canonical(plan.config)),
        sha256: hashJson(plan.config),
      },
    ];
    if (journal.request && journal.prepared && journal.deployment && journal.controllerSignature) {
      const rev2 = await activation.configurationDocument(
        enrollmentDraft(),
        input.configurationPins
          ? async (operationId) => Boolean(await input.configurationPins!.journal(operationId))
          : undefined,
      );
      if (rev2) docs.push(rev2);
    }
    return docs;
  }
  async function readStorage(): Promise<Web2MediaStorageView | null> {
    const view = await storage.read();
    if (
      !view ||
      view.state !== "saved" ||
      !view.generation ||
      !input.configurationPins ||
      !journal.plan ||
      (!journal.enrollment && !journal.prepared)
    )
      return view;
    let docs: Array<{ operationId: Hex; uri: string; bytes: Uint8Array; sha256: Hex }>;
    try {
      docs = await configurationDocuments();
    } catch {
      return view;
    }
    for (const doc of docs) {
      if (!(await input.configurationPins.isConfirmedAt(doc.operationId, view.generation))) {
        return { ...view, configurationMissing: true };
      }
    }
    return view;
  }
  let storageCache = await readStorage();
  let speechCache = await speech.read();
  let telegramCache: Web2TelegramBotView | null = input.telegram
    ? await input.telegram.read()
    : null;
  let handshakeCheckCache: Web2HandshakeCheckResult | undefined;
  function handshakeView(name: Web2HandshakeRecords | null): Web2HandshakeView | null {
    if (!name) return null;
    const redirectRunning = input.installation?.handshakeRedirectServed?.();
    return {
      ...name,
      ...(redirectRunning === undefined ? {} : { redirectRunning }),
      ...(handshakeResolver ? { checkAvailable: true } : {}),
      ...(handshakeCheckCache ? { check: structuredClone(handshakeCheckCache) } : {}),
    };
  }
  function ensMirrorSelection(): Web2EnsMirrorSelection | null {
    if (input.hostedOrigin || journal.hostedOrigin) return null;
    if (!journal.request || !journal.plan) return null;
    return {
      communityId: journal.plan.config.communityId,
      origin: journal.request.origin,
    };
  }
  let ensMirrorTurn = 0;
  /** The read asks the community's own site, which can take seconds just after a
   * start. Nothing can be done with the mirror before the community is live, so
   * until then no approval waits for it. A later read or action wins. */
  async function refreshEnsMirror(): Promise<void> {
    const turn = ++ensMirrorTurn;
    if (!input.ensMirror || input.hostedOrigin || journal.hostedOrigin) {
      ensMirrorCache = null;
      return;
    }
    const read = input.ensMirror.read(ensMirrorSelection()).then((view) => {
      if (turn === ensMirrorTurn) ensMirrorCache = view;
    });
    if (input.publishing && !publishing.snapshot()?.live) read.catch(() => {});
    else await read;
  }
  let ensMirrorCache: Web2EnsMirrorView | null =
    input.ensMirror && !input.hostedOrigin && !journal.hostedOrigin
      ? await input.ensMirror.read(ensMirrorSelection())
      : null;
  // Missing or unresolved host feature choice fails closed (speech required).
  // Any speech-consuming feature (Study/Karaoke/Dance activation) also requires speech.
  const speechRequired =
    input.speechRequired !== false || Boolean(input.activation);
  async function hasVerifiedSpeech(): Promise<boolean> {
    if (!input.speechCredential) return false;
    speechCache = await speech.read();
    const definitive =
      speechCache?.definitiveObservation?.outcome ??
      speechCache?.observation?.outcome;
    return speechCache?.state === "saved" && definitive === "ok";
  }
  async function requireVerifiedSpeech() {
    if (!speechRequired) return;
    insist(input.speechCredential, "speech_credential_unavailable", 503);
    insist(
      await hasVerifiedSpeech(),
      "web2_speech_credential_required",
      409,
    );
  }
  function approvalBlock(): Web2WizardView["approvalBlock"] {
    if (input.serviceHomeMatched === undefined) return;
    if (!input.serviceHomeMatched) return "web2_signed_home_required";
    if (storageCache?.state !== "saved" || storageCache.observation?.outcome !== "ok")
      return "web2_storage_check_required";
    // An older definitive success cannot replace the most recent observation.
    if (
      speechRequired &&
      (speechCache?.state !== "saved" || speechCache.observation?.outcome !== "ok")
    )
      return "web2_speech_check_required";
  }
  async function requireApprovalInputs() {
    if (input.serviceHomeMatched === undefined) return;
    storageCache = await readStorage();
    if (speechRequired) speechCache = await speech.read();
    const block = approvalBlock();
    if (block) throw new CommunityError(block, 409);
  }
  let busy = false,
    active: Promise<unknown> = Promise.resolve();
  function unsignedCommitment() {
    insist(
      journal.prepared && journal.plan && journal.installPlan,
      "web2_installation_review_required",
      409,
    );
    return unsignedInstallationPlanCommitment({
      enrollmentId: journal.prepared.enrollmentId,
      communityId: journal.plan.profile.communityId,
      installationId: journal.plan.profile.installationId,
      ...journal.installPlan.binding,
    });
  }
  function installationChallenge() {
    if (!journal.prepared || !journal.plan || !journal.installPlan) return null;
    return installationPlanCommitmentTypedData(
      parsePlan(journal.plan).profile,
      unsignedCommitment(),
    );
  }
  function canReselect() {
    if (!input.installation?.checkReselection || !canReselectInstallation(journal)) return false;
    const view = publishing.snapshot();
    return !view?.pending && (!view?.renewal || view.renewal.state === "review");
  }
  const hasRegistration = () => registrationOf(journal) !== undefined;
  /** Every attempt that could send the first registration stores pending
   * "redeem" before it reaches the service: install's inline redeem, redeem,
   * and a reconcile that redeems. Until a registration is recorded, that
   * attempt may or may not have reached the service. The stored value does
   * not depend on later host observations, and a status-only reconcile
   * (stored as "reconcile") never blocks installing. */
  const registrationAmbiguous = () => registrationUnconfirmed(journal);
  // Keep the saved request authoritative and leave recovery after approval alone.
  function requireSignInOrigin() {
    if (journal.controllerSignature || journal.installationCommitment ||
        hasRegistration() || registrationAmbiguous()) return;
    const hostname = input.dns?.snapshot().verifiedHostname;
    // Every dynamic allocation is a direct child. Reject an incompatible
    // suffix before reserving anything, then check the exact allocation below.
    const hostedOrigin = ports && hosted.supported.length
      ? ports.expectedOrigin ?? "https://site." + ports.issuer.zone
      : undefined;
    const origin = journal.request?.origin ?? journal.primaryDraft?.choice?.request.origin ??
      journal.hostedOrigin?.allocation?.body.origin ??
      (hostname && !journal.hostedOrigin ? "https://" + hostname : hostedOrigin);
    if (origin) insist(supportsOrdinarySignIn(origin), "web2_sign_in_origin_unsupported", 409);
  }
  // The signed policy and the community key are fixed for this process, so one
  // pass is enough. A refusal or failed read is never remembered.
  let activationCommunityChecked = false;
  /** Check the Learning and Dance pair until the owner approves installation.
   * From then on the Wizard is how an installation or registration recovers,
   * and activation-prepare still refuses a wrong pair. */
  async function requireActivationCommunity() {
    if (
      activationCommunityChecked ||
      journal.installationCommitment !== null ||
      hasRegistration() ||
      registrationAmbiguous()
    )
      return;
    const key =
      journal.plan?.profile.communityKey ??
      journal.hostedOrigin?.binding.communityKey ??
      preassignedCommunityKey;
    await requireWeb2ActivationCommunity({
      policy,
      activation: input.activation,
      communityId: key && directoryInstanceId(policy.deployment.chainId, key),
    });
    activationCommunityChecked = true;
  }
  /** Refuse, by name, containers that installation would refuse later. Every
   * time, because one can appear between two approvals. From the owner's
   * installation approval on, this must not stand in the way of recovery. */
  async function requireFreeStateStorage() {
    if (
      !input.installation?.stateWriterConflicts ||
      journal.installationCommitment !== null ||
      hasRegistration() ||
      registrationAmbiguous()
    )
      return;
    let containers;
    try {
      containers = await input.installation.stateWriterConflicts();
    } catch (cause) {
      const error = new CommunityError("web2_state_writer_check_unavailable", 503);
      error.cause = cause;
      throw error;
    }
    if (containers.length)
      throw new CommunityError(STATE_WRITER_CODE, 409, { containers });
  }
  let checkingStateStorage: Promise<void> | undefined;
  /** The same check outside an action. The host does one operation at a time,
   * so it holds `busy`, and a second page waits for the same answer. A running
   * action has already made the check itself. */
  async function preflightStateStorage() {
    if (!checkingStateStorage) {
      if (busy) return;
      busy = true;
      checkingStateStorage = requireFreeStateStorage().finally(() => {
        busy = false;
        checkingStateStorage = undefined;
      });
      active = checkingStateStorage.catch(() => {});
    }
    await checkingStateStorage;
  }
  /** The host's own refusal has no names. Add them for the owner if they can
   * still be read. */
  async function withStateWriters(error: unknown): Promise<unknown> {
    if (
      !(error instanceof Error) ||
      error.message !== STATE_WRITER_CODE ||
      (error instanceof CommunityError && error.details)
    )
      return error;
    const containers = await input.installation?.stateWriterConflicts?.().catch(() => []);
    const named = new CommunityError(STATE_WRITER_CODE, 409, { containers: containers ?? [] });
    named.cause = error;
    return named;
  }
  let approvalExpired = false;
  /** The registrar renews only an expired approval, so nobody else can replace
   * one that the owner may be signing. Setup waits for that moment instead. */
  function approvalRenewal() {
    if (enrollmentStep(journal) !== "approve" || !approvalRenewable(journal)) return undefined;
    const at = journal.prepared!.expiresAt, left = at - clock();
    // A policy with short approvals must still have time to offer one.
    const hold = Math.min(APPROVAL_HOLD_SECONDS, Math.floor(policy.challengeSeconds / 2));
    return left < hold ? { at, due: left <= 0 } : undefined;
  }
  /** Ask the registrar for the current approval. It renews an expired one and
   * returns any other unchanged. True when there is a new one to sign. */
  async function renewApproval(): Promise<boolean> {
    insist(journal.prepared && journal.plan, "web2_prepare_required", 409);
    await hosted.requireCurrent();
    const current = await client.prepare(parsePlan(journal.plan));
    if (canonical(current) === canonical(journal.prepared)) return false;
    Object.assign(journal, withRenewedApproval(journal, current));
    approvalExpired = true;
    return true;
  }
  /** Recover from a refusal caused by an expired approval: record a
   * registration that got through before the deadline, or renew the approval.
   * False leaves the refusal as it was. */
  async function recoverApproval(
    error: unknown,
    action: string,
    options: { skipStatusRead?: boolean } = {},
  ): Promise<boolean> {
    const { renewable, expired } = isRenewableApprovalFailure(
      error,
      journal,
      action,
      clock(),
    );
    if (!renewable) return false;
    const sentBefore = registrationOf(journal)?.state === "dispatched";
    if (expired && journal.controllerSignature && !options.skipStatusRead) {
      const status = await client
        .status(journal.prepared!, journal.controllerSignature)
        .catch((refused) => {
          if (refused instanceof CommunityError && refused.code === "hosted_authorization_refused")
            return null;
          throw refused;
        });
      if (status) journal.enrollment = status;
      const state = registrationOf(journal)?.state;
      // A registration just found may only be waiting for the chain. One that
      // was already known to be sent has not arrived, and sending it again
      // takes a current approval.
      if (
        state === "consumed" ||
        state === "reverted" ||
        (state === "dispatched" && !sentBefore)
      ) {
        journal.pending = null;
        journal.phase =
          journal.observation?.state === "running"
            ? "running"
            : state === "consumed" ? "registered" : "pending";
        return true;
      }
    }
    try {
      return await renewApproval();
    } catch (refused) {
      if (!(refused instanceof CommunityError && refused.code === "enrollment_inactive")) throw refused;
      // The registrar will not renew it.
      if (expired) throw new CommunityError("web2_approval_expired", 409);
      return false;
    }
  }
  let delivery: "waiting" | OwnerBudgetGrant = "waiting";
  let deliveryRefusal: string | undefined;
  let deliveryTerminal = false;
  /** Runs before each state read and each action, until publishing has been prepared. */
  async function refreshPublishingDelivery() {
    if (!input.publishingDelivery || publishing.snapshot() !== null) return;
    try {
      delivery = await input.publishingDelivery();
      deliveryRefusal = undefined;
      deliveryTerminal = false;
    } catch (error) {
      delivery = "waiting";
      const code = error instanceof CommunityError ? error.code : "publishing_delivery_unreadable";
      deliveryTerminal = error instanceof CommunityError && error.status !== 503;
      // The page reads often. Log each reason once.
      if (code !== deliveryRefusal) console.error(JSON.stringify({ event: "publishing_delivery_refused", code }));
      deliveryRefusal = code;
    }
  }
  let registrationService: "open" | "closed" | "outdated" = "closed";
  let registrationServiceRefusal: string | undefined;
  /** Installing leads straight to registering. The first approval does not need
   * the registrar, and it stays closed until the owner has given that one. */
  const needsRegistrar = () => ["install", "register"].includes(enrollmentStep(journal));
  async function registrarOpen(): Promise<boolean> {
    try {
      registrationService = await registrar.readiness(journal.prepared!);
      registrationServiceRefusal = undefined;
    } catch (error) {
      const code = error instanceof CommunityError ? error.code : "hosted_readiness_unreadable";
      registrationService = code === "hosted_readiness_unsupported" ? "outdated" : "closed";
      // The page reads often. Log each reason once.
      if (code !== registrationServiceRefusal) console.error(JSON.stringify({ event: "registration_readiness_unread", code }));
      registrationServiceRefusal = code;
    }
    return registrationService === "open";
  }
  /** Runs before each state read. An action in progress reads it itself. */
  async function refreshRegistrationService() {
    if (!busy && ingress) {
      await refreshPrimary();
      const queue = replacement();
      if (queue && !queue.pending() && (queue !== lastStatusQueue || reading)) {
        // A slow registrar leaves the checking page visible. Only a verified
        // answer can enable the button, even after this state read returns.
        await readPrimaryBriefly();
      }
    }
    if (!busy && needsRegistrar()) await registrarOpen();
  }
  const postingWallet = input.publishing
    ? createPostingWallet({
        chain: input.publishing.chain.client,
        chainId: policy.deployment.chainId,
        waitingSongs: input.waitingSongs,
      })
    : null;
  /** Read with the state while publishing is live. */
  async function refreshPostingWallet() {
    const config = journal.plan?.config;
    if (postingWallet && config && publishing.snapshot()?.live)
      await postingWallet.refresh(config.publisher, config.communityId);
  }
  let room: PostRoom | undefined;
  let publisherFundingShortfall:
    | { address: Hex; chainId: number; minimumWei: string; balanceWei: string }
    | undefined;
  async function refreshPostRoom() {
    if (publishing.snapshot()?.live) room = await input.postRoom?.();
  }
  let backupCopy: BackupCopy | undefined;
  async function refreshBackupCopy() {
    if (publishing.snapshot()?.live) backupCopy = await input.backupCopy?.();
  }
  async function refreshTelegram() {
    if (input.telegram)
      telegramCache = await input.telegram.read().catch(() => telegramCache);
  }
  async function refreshSpeech() {
    if (input.speechCredential && !busy)
      speechCache = await speech.read().catch(() => speechCache);
  }
  const snapshotTimes = new WeakMap<Web2WizardView, number>();
  function snapshot(nowSeconds = clock()): Web2WizardView {
    const e = journal.prepared
      ? parseEnrollment(journal.prepared.enrollment)
      : null;
    const block = enrollmentStep(journal) === "approve" ? approvalBlock() : undefined;
    const renewal = block ? undefined : approvalRenewal();
    const publishingView = publishing.snapshot(nowSeconds);
    const primaryRecheck = opening ?? replacement()?.view();
    const view: Web2WizardView = structuredClone({
      schema: "pirate.web2-wizard-view/1",
      revision: journal.revision,
      phase: journal.phase,
      busy,
      ...(input.returned ? { returned: true as const } : {}),
      signingOrigin,
      serverPublisher,
      publishing: publishingView,
      ...(input.publishingDelivery
        ? publishingView !== null
          ? { publishingDelivery: "ready" as const }
          : deliveryTerminal && deliveryRefusal
            ? { publishingDelivery: "refused" as const, publishingDeliveryRefusal: deliveryRefusal }
            : delivery === "waiting"
              ? { publishingDelivery: delivery }
              : { publishingDelivery: "ready" as const, publishingTerms: delivery }
        : {}),
      activation: activation.snapshot(),
      mediaStorage: storageCache,
      speechRequired,
      speechCredential:
        speechRequired || speechCache?.state === "saved" ? speechCache : null,
      telegram: telegramCache,
      ...(publishingView?.live && postingWallet?.snapshot() ? { postingWallet: postingWallet.snapshot()! } : {}),
      ...(publisherFundingShortfall ? { publisherFundingShortfall } : {}),
      ...(publishingView?.live && room ? { postRoom: room } : {}),
      ...(publishingView?.live && backupCopy ? { backupCopy } : {}),
      dns: input.dns?.snapshot() ?? null,
      ...(primaryChoice ? { primaryChoice, primaryReady } : {}),
      ...(paused() ? { primaryDraftStage: journal.primaryDraft?.choice ? "saved" as const : "edit" as const } : {}),
      ...(primaryApproval ? { primaryApproval: primaryApproval === "hns_primary_approval_unreadable"
        ? primaryApproval : deliveryFault ?? primaryApproval } : {}),
      ...(primaryRecheck ? { primaryRecheck } : {}),
      ...(deliveryFault && !primaryApproval ? { primaryDeliveryFailed: true } : {}),
      ensMirror:
        input.ensMirror && ensMirrorCache
          ? input.ensMirror.syncView(ensMirrorCache, ensMirrorSelection())
          : ensMirrorCache,
      ...(input.ensMirrorDown ? { ensMirrorDown: true as const } : {}),
      ...(input.handshake === undefined ? {} : { handshake: handshakeView(input.handshake) }),
      ...(!journal.request && journal.identity ? { identity: journal.identity } : {}),
      communityAddress: journal.hostedOrigin?.binding.communityAddress ?? null,
      ...(input.comments === undefined ? {} : { comments: input.comments }),
      ...(requiredController ? { requiredController } : {}),
      walletChangeAvailable: selectionClearable(journal),
      supportedCommunityAddresses: hosted.supported,
      notice,
      policy: {
        chainId: policy.deployment.chainId,
        serviceOrigin: policy.serviceOrigin,
        admissionPolicy: configuration.policies.admission,
        controllerInitialWei: policy.controllerInitialWei,
        publisherInitialWei: policy.publisherInitialWei,
      },
      selection:
        journal.request && journal.plan
          ? {
              name: journal.request.name,
              origin: journal.request.origin,
              controller: journal.request.controller,
              publisher: journal.request.publisher,
              communityId: journal.plan.config.communityId,
              installationId: journal.plan.config.installationId,
              configurationUri: journal.plan.uri,
              ...(journal.plan.config.app.memberOrigins && {
                memberOrigins: [...journal.plan.config.app.memberOrigins],
              }),
            }
          : null,
      challenge: block ? null : journal.prepared?.typedData ?? null,
      ...(block ? { approvalBlock: block } : {}),
      enrollment: journal.enrollment,
      enrollmentStep: enrollmentStep(journal),
      ...(needsRegistrar() ? { registrationService } : {}),
      controllerAuthorized: Boolean(journal.controllerSignature),
      approvalExpired: approvalExpired && !journal.controllerSignature,
      ...(renewal ? { approvalRenewal: renewal } : {}),
      registrationRetryRequired: !busy && registrationAmbiguous(),
      installationUnconfirmed: !busy && journal.pending === "install",
      fundingAvailable: fundingEnabled(e),
      fundingAuthorized: Boolean(journal.recipientProofs),
      recipients: fundingEnabled(e) && e
        ? initialRecipients(e, policy)
            .filter((r) => r.value > 0n)
            .map((r) => ({ address: r.address, value: String(r.value) }))
        : [],
      installationAvailable: Boolean(input.installation),
      ...(input.installation?.stateWriterConflicts ? { stateWritersChecked: true as const } : {}),
      installationReselectionAvailable: canReselect(),
      installPlan: journal.installPlan,
      installationApproved: journal.installationCommitment !== null,
      installationChallenge: installationChallenge(),
      observation: journal.observation
        ? {
            planId: journal.observation.planId,
            planDigest: journal.observation.planDigest,
            installationId: journal.observation.installationId,
            state: journal.observation.state,
          }
        : null,
    });
    snapshotTimes.set(view, nowSeconds);
    return view;
  }
  // This transition performs no remote write. Keep the selected original in memory and
  // on disk until the host has checked the consumed transaction and retired target.
  async function reselectInstallation(value: unknown) {
    const body = object(structuredClone(value));
    exact(body, ["revision", "planId", "planDigest"]);
    insist(!busy && body.revision === journal.revision, "web2_revision_changed", 409);
    insist(canReselect() && input.installation?.checkReselection, "web2_reselection_unavailable", 409);
    busy = true;
    try {
      await publishing.assertReselectionAvailable();
      const next = await reselectRegisteredPlan(store, input.installation.checkReselection.bind(input.installation), body);
      // A sync failure can follow a successful rename. Reopen the durable journal
      // before admitting any further writes in that case.
      try { await save(next); } catch (error) { reopenRequired = true; throw error; }
      Object.assign(journal, next);
    } finally {
      busy = false;
    }
    return snapshot();
  }
  /** Refuse a wallet other than the one in the services file before any network
   * read or write. A signed selection keeps its own recovery. */
  function requireSelectedController(action: string, body: Record<string, unknown>) {
    if (!requiredController || journal.controllerSignature) return;
    const retained = journal.request ?? journal.hostedOrigin?.binding;
    const chosen =
      action === "prepare"
        ? body.controller
        : ["resume-prepare", "authorize", "redeem"].includes(action)
          ? retained?.controller
          : undefined;
    // The action itself refuses a missing or malformed address.
    if (typeof chosen !== "string") return;
    insist(
      chosen.trim().toLowerCase() === requiredController,
      "web2_controller_not_selected",
      409,
    );
  }
  /** Forget a wallet choice that nobody has signed. */
  async function clearSelection(body: Record<string, unknown>) {
    exact(body, []);
    const local = Boolean(planning && journal.primaryDraft?.choice && !journal.request &&
      !journal.pending && journal.phase === "empty");
    insist(local || selectionClearable(journal), "web2_wallet_change_unavailable", 409);
    const invalidate = journal.primaryDraft !== undefined;
    if (invalidate) insist(planning && primaryChoice && input.hostInstallationId, "web2_primary_review_required", 409);
    const next = {
      ...journal,
      ...(invalidate && { primaryDraft: {
        ...primaryChoice!, hostInstallationId: input.hostInstallationId!,
        installationId: journal.primaryDraft?.installationId ?? journal.plan!.config.installationId,
        revision: journal.revision + 1, choice: null,
      } }),
      request: null,
      plan: null,
      deployment: null,
      prepared: null,
      phase: "empty" as const,
      revision: journal.revision + 1,
    };
    busy = true;
    try {
      await save(next);
      Object.assign(journal, next);
      reviewed = false;
      approvalExpired = false;
      // Recheck the next selection even when it retains its directory ID.
      activationCommunityChecked = false;
    } catch (error) {
      // A directory sync failure can follow a successful rename.
      reopenRequired = true;
      throw error;
    } finally {
      busy = false;
    }
    return snapshot();
  }
  function requiresPrimaryChoice(action: string) {
    return primaryChoice !== undefined && (action === "prepare" || action === "resume-prepare");
  }
  async function run(action: string, value: unknown) {
    const body = object(structuredClone(value));
    const revision = integer(body.revision, 0, Number.MAX_SAFE_INTEGER);
    insist(
      !busy && revision === journal.revision,
      "web2_revision_changed",
      409,
    );
    delete body.revision;
    if (action === "primary-recheck") {
      busy = true;
      try {
        await refreshPrimary();
        const queue = replacement();
        insist(queue && enrollmentStep(journal) === "registered", "web2_revision_changed", 409);
        await serializePrimary(async () => {
          insist(replacement() === queue, "web2_revision_changed", 409);
          await queue.submit(body);
          attempts = 0;
        });
        // Share the background read. Return a pending view on slow status,
        // but still report a promptly confirmed change to the paired caller.
        await readPrimaryBriefly();
        insist(!queue.superseded(body.nonce), "web2_revision_changed", 409);
      } finally { busy = false; }
      return snapshot();
    }
    if (action === "selection-clear") return clearSelection(body);
    requireSelectedController(action, body);
    // Check intent before any preflight or the error path that saves the journal.
    if (action === "prepare" && hasPrimaryChoice(action, body)) {
      exact(body, ["controller", "publisher", "noticeAccepted", "hostnameMode", "hostname"]);
      insist(body.noticeAccepted === true, "pilot_notice_required", 409);
      const { hostname, origin } = primaryOrigin(body);
      const roles = selectionRoles(body);
      insist(
        !journal.request && !journal.hostedOrigin && !input.handshake &&
          (!primaryChoice || primaryChoice.hostname === hostname) &&
          (ports?.expectedOrigin === undefined || ports.expectedOrigin === origin) &&
          matchesPrimaryDns(input.dns?.snapshot(), hostname),
        "web2_original_selection_changed",
        409,
      );
      insist(
        roles.controller !== roles.publisher && (!serverPublisher || roles.publisher === serverPublisher.address),
        "web2_server_publisher_changed",
        409,
      );
      insist(ingress && primaryChoice, "hns_primary_trust_unavailable", 503);
      delete body.hostname;
      delete body.hostnameMode;
    } else if (requiresPrimaryChoice(action)) {
      insist(action === "resume-prepare" && journal.request?.hostnameMode === "hns-primary" && ingress,
        "web2_original_selection_changed", 409);
    }
    if (requiresPrimaryChoice(action) && ingress) {
      requireExistingMemberPlan();
      try { requireCanonicalTrust(ingress); }
      catch { throw new CommunityError("hns_primary_trust_unavailable", 503); }
    }
    if (action === "identity-save") {
      insist(!journal.request && !Object.hasOwn(journal, "hostedOrigin") && journal.phase === "empty",
        "web2_original_selection_changed", 409);
      const next = { ...journal, identity: communityIdentityFrom(body), revision: revision + 1 };
      busy = true;
      try {
        if (planning) {
          // Keeping an unchanged choice retains its reviewed revision. Every
          // edit, including returning to an earlier label, needs new review.
          if (journal.primaryDraft?.choice && canonical(next.identity) === canonical(journal.identity)) {
            await checkedDraft();
          } else {
            next.primaryDraft = await buildPrimaryDraft(next.identity, next.revision,
              journal.primaryDraft?.installationId ?? publicId());
            reviewed = false;
          }
        }
        await save(next);
        Object.assign(journal, next);
      } catch (error) {
        // A directory sync failure can follow a successful rename.
        reopenRequired = true;
        throw error;
      } finally {
        busy = false;
      }
      return snapshot();
    }
    // Enforce fail-closed recovery fences for ambiguous registration first,
    // allow read-only re-display of an already-saved install plan, and then
    // fence any other action while an install apply remains unconfirmed.
    assertWeb2RegistrationActionAllowed(journal, action);
    if (OWNER_APPROVAL_ACTIONS.includes(action)) {
      // Outside the step below, so a refusal leaves the saved journal unchanged.
      busy = true;
      try {
        requireSignInOrigin();
        await requireActivationCommunity();
        await requireFreeStateStorage();
        if ((action === "authorize" && !journal.controllerSignature) || action === "approval-renew" ||
            (action === "redeem" && !journal.controllerSignature && Object.hasOwn(body, "signature")))
          await requireApprovalInputs();
      } finally {
        busy = false;
      }
    }
    if (canRedisplaySavedInstallPlan(journal, action)) {
      exact(body, []);
      insist(input.installation, "web2_installation_unavailable", 503);
      await requireVerifiedSpeech();
      checkInstallationPlan(journal.installPlan!, journal.installDraft);
      await refreshRegistrationService();
      return snapshot();
    }
    assertWeb2InstallActionAllowed(journal, action);
    let renewalReply: RenewalConsentView | Web2ActionView["renewalRetry"];
    let uncertainInstall = false;
    let observeOnly = false;
    // An ambiguous registration is settled only by a status read that finds
    // it or by an explicit redeem. An empty status keeps the marker, so a
    // reload or another tab cannot redeem on its own.
    const ambiguousBefore = registrationAmbiguous();
    let keepPending = false;
    let statusRecheckFailed = false;
    let recheckedNoRegistration = false;
    let alreadyExpiredBeforeRedeem = false;
    let adoptingDraft = false;
    busy = true;
    try {
      if (action === "resume-prepare") {
        exact(body, []);
        const binding = journal.hostedOrigin?.binding;
        const original = journal.request ?? binding;
        insist(original, "web2_prepare_required", 409);
        // An interrupted reservation can precede both the plan and request.
        Object.assign(body, {
          controller: original.controller,
          publisher: original.publisher,
          noticeAccepted: true,
          ...(binding ? { communityAddress: binding.communityAddress } : {}),
        });
        action = "prepare";
      }
      if (action === "prepare") {
        const named = Object.hasOwn(body, "communityAddress");
        exact(body, [
          "controller",
          "publisher",
          "noticeAccepted",
          ...(named ? ["communityAddress"] : []),
        ]);
        insist(body.noticeAccepted === true, "pilot_notice_required", 409);
        if (journal.request || journal.hostedOrigin)
          insist(
            named === Boolean(journal.hostedOrigin),
            "web2_original_selection_changed",
            409,
          );
        // A stale named draft must never supersede a verified domain. An
        // existing reservation still owns its original recovery operation.
        if (named && !journal.hostedOrigin)
          insist(!input.dns?.snapshot().verifiedHostname, "web2_verified_domain_selected", 409);
        const communityAddress = named ? hosted.select(body.communityAddress) : null;
        let dnsSelection: Pick<SelectionInput, "name" | "origin"> | undefined;
        if (primaryChoice) {
          insist(!communityAddress && journal.identity && ingress, "web2_original_selection_changed", 409);
          dnsSelection = { name: journal.identity.name, origin: ingress.origin };
        } else if (!communityAddress) {
          insist(input.dns, "web2_dns_unavailable", 503);
          const dnsState = input.dns.snapshot();
          insist(
            dnsState.verifiedHostname !== null && dnsState.selection !== null,
            "web2_dns_control_required",
            409,
          );
          dnsSelection = {
            name: journal.identity?.name ?? dnsState.selection.name,
            origin: httpsOrigin(`https://${dnsState.verifiedHostname}`),
          };
        }
        const roles = selectionRoles(body);
        await requireVerifiedSpeech();
        await requireApprovalInputs();
        adoptingDraft = !!journal.primaryDraft;
        if (!journal.request) {
          insist(
            input.publisherProof && serverPublisher,
            "publisher_custody_binding_unavailable",
            503,
          );
          const selectedPublisher = await input.publisherProof.selected();
          insist(
            canonical(selectedPublisher) === canonical(serverPublisher) &&
              roles.publisher === serverPublisher.address &&
              roles.controller !== serverPublisher.address,
            "web2_server_publisher_changed",
            409,
          );
          insist(
            ownerOnly(configuration.policies.admission),
            "web2_first_song_configuration_required",
            409,
          );
          if (preassignedCommunityKey !== undefined) {
            const expectedCommunityId = directoryInstanceId(
              policy.deployment.chainId,
              preassignedCommunityKey,
            );
            if (input.checkCommunityUnregistered) {
              await input.checkCommunityUnregistered(expectedCommunityId);
            } else {
              const chainClient =
                input.activation?.chain.client ?? input.publishing?.chain.client;
              insist(
                chainClient,
                "web2_preassigned_community_check_unavailable",
                503,
              );
              let alreadyRegistered = false;
              try {
                const existing = (await chainClient.readContract({
                  address: policy.deployment.directory,
                  abi: directoryV3Abi,
                  functionName: "getCommunity",
                  args: [expectedCommunityId],
                })) as { configurationRevision: bigint };
                if (existing.configurationRevision > 0n) alreadyRegistered = true;
              } catch (error) {
                const walk = (e: unknown): boolean => {
                  if (!e || typeof e !== "object") return false;
                  const row = e as {
                    data?: { errorName?: string };
                    raw?: string;
                    cause?: unknown;
                    shortMessage?: string;
                  };
                  if (
                    row.data?.errorName === "UnknownCommunity" ||
                    row.raw === "0x965fdda9" ||
                    (typeof row.shortMessage === "string" &&
                      row.shortMessage.includes("UnknownCommunity"))
                  )
                    return true;
                  return walk(row.cause);
                };
                if (!walk(error)) {
                  throw new CommunityError(
                    "web2_preassigned_community_check_unavailable",
                    503,
                  );
                }
              }
              insist(
                !alreadyRegistered,
                "web2_preassigned_community_already_registered",
                409,
              );
            }
          }
        }
        const selected: SelectionInput = communityAddress
          ? await hosted.prepare(communityAddress, roles, journal.identity?.name)
          : { ...roles, ...dnsSelection! };
        // The issuer's authenticated receipt is now durable, even on a refusal.
        if (communityAddress && !journal.request)
          insist(supportsOrdinarySignIn(selected.origin), "web2_sign_in_origin_unsupported", 409);
        const binding = journal.hostedOrigin?.binding;
        const request = binding
          ? { ...selected, originOperationId: hashJson(binding) }
          : primaryChoice
            ? { ...selected, ...primaryChoice, hostInstallationId: input.hostInstallationId! }
            : selected;
        const choice = journal.primaryDraft ? await requireReview(request) : undefined;
        if (journal.request) {
          insist(
            canonical(request) === canonical(journal.request),
            "web2_original_selection_changed",
            409,
          );
        } else if (choice) {
          // Only here, after the regular first-use checks, can consent enter
          // the pending journal. A local save cannot take this branch.
          journal.request = choice.request;
          journal.plan = choice.plan;
          journal.deployment = choice.deployment;
        } else {
          insist(!planning, "web2_primary_review_required", 409);
          const { plan, deployment } = await prepareWeb2WizardRegistration(
            policy,
            configuration,
            template,
            selected,
            binding?.communityKey ?? preassignedCommunityKey,
            binding?.installationId,
            binding ? hostedMemberOrigins : primaryMemberOrigins,
          );
          journal.request = request;
          journal.plan = wire(planDocument(plan));
          journal.deployment = deployment;
        }
        if (!journal.prepared) {
          // Fence every attempt, including a retry after a failed earlier save.
          journal.revision++;
          journal.pending = "prepare";
          journal.phase = "pending";
          await save();
          const plan = parsePlan(journal.plan);
          await hosted.requireCurrent();
          if (readMemberPage) {
            const current = await readMemberPage();
            insist(ingress?.phone && canonical(current) === canonical(page) &&
              canonical(current.phone) === canonical(ingress.phone) &&
              canonical(current.phone.origins) === canonical(plan.config.app.memberOrigins) &&
              current.expectedCommunityId === plan.config.communityId && current.canonicalOrigin === plan.config.app.origin,
              "named_member_page_required", 409);
          }
          if (choice) await requireReview(request);
          await pinRegistered(plan);
          await hosted.requireCurrent();
          if (choice) await requireReview(request);
          const prepared = await client.prepare(plan);
          if (choice) {
            insist(prepared.enrollmentId === choice.enrollmentId &&
              parseEnrollment(prepared.enrollment).inviteId === null, "hosted_signing_request_changed", 409);
            journal.primaryDraft = null;
          }
          journal.prepared = prepared;
        }
        journal.phase = "prepared";
      } else if (action === "authorize") {
        exact(body, Object.hasOwn(body, "signature") ? ["signature"] : []);
        insist(journal.prepared, "web2_prepare_required", 409);
        let replaced = false;
        if (Object.hasOwn(body, "signature")) {
          const proof = signature(body.signature);
          insist(
            journal.controllerSignature === null ||
              journal.controllerSignature === proof,
            "web2_original_authorization_changed",
            409,
          );
          // Signed after the deadline: replace it now if the registrar can,
          // or let the registrar refuse it later.
          replaced =
            journal.controllerSignature === null &&
            journal.prepared.expiresAt <= clock() &&
            approvalRenewable(journal) &&
            (await renewApproval().catch(() => false));
          if (!replaced) {
            journal.controllerSignature = proof;
            approvalExpired = false;
          }
        }
        insist(
          journal.controllerSignature || replaced,
          "web2_controller_proof_required",
          409,
        );
        journal.phase = "prepared";
      } else if (action === "approval-renew") {
        exact(body, []);
        insist(approvalRenewal()?.due, "web2_approval_renewal_not_due", 409);
        // Nothing was signed, so the owner is not asked to approve again.
        await renewApproval();
        approvalExpired = false;
        journal.phase = "prepared";
      } else if (action === "registration-status") {
        // Status only: never redeems or tops up.
        exact(body, []);
        insist(journal.prepared && journal.controllerSignature, "web2_prepare_required", 409);
        journal.enrollment = await client.status(journal.prepared, journal.controllerSignature);
        const transition = resolveRegistrationStatusTransition({
          ambiguousBefore,
          hasRegistration: hasRegistration(),
          hasConsumedRegistration: journal.enrollment.operations.some(
            (o) => o.kind === "registration" && o.state === "consumed",
          ),
          observationState: journal.observation?.state,
        });
        keepPending = transition.keepPending;
        if (transition.nextPhase !== null) journal.phase = transition.nextPhase;
      } else if (
        action === "redeem" ||
        action === "topup" ||
        action === "reconcile"
      ) {
        exact(
          body,
          action === "redeem" && Object.hasOwn(body, "signature")
            ? ["signature"]
            : action === "topup" && Object.hasOwn(body, "proofs")
              ? ["proofs"]
              : [],
        );
        insist(journal.prepared, "web2_prepare_required", 409);
        if (action === "redeem" && Object.hasOwn(body, "signature")) {
          insist(
            journal.rejectedAuthorizations.length < 32,
            "web2_authorization_limit",
            409,
          );
          const proof = signature(body.signature);
          insist(
            journal.controllerSignature === null ||
              journal.controllerSignature === proof,
            "web2_original_authorization_changed",
            409,
          );
          journal.controllerSignature = proof;
        }
        insist(
          journal.controllerSignature,
          "web2_controller_proof_required",
          409,
        );
        if (action === "redeem" && input.installation)
          insist(
            journal.observation?.state === "running",
            "web2_installation_required",
            409,
          );
        if (
          action === "redeem" &&
          !journal.enrollment?.operations.some(
            (op) => op.kind === "registration" && op.state === "consumed",
          )
        )
          insist(
            journal.installationCommitment !== null,
            "web2_installation_commitment_required",
            409,
          );
        if (action === "topup" && Object.hasOwn(body, "proofs")) {
          insist(
            journal.recipientProofs !== null &&
              canonical(body.proofs) === canonical(journal.recipientProofs),
            "web2_browser_publisher_proof_refused",
            403,
          );
          insist(
            Array.isArray(body.proofs) && body.proofs.length <= 2,
            "recipient_proofs_required",
          );
          const proofs = body.proofs.map((value) => {
            const p = object(value);
            exact(p, ["recipient", "signature"]);
            return {
              recipient: address(p.recipient),
              signature: signature(p.signature),
            };
          });
          insist(
            journal.recipientProofs === null ||
              canonical(proofs) === canonical(journal.recipientProofs),
            "web2_original_authorization_changed",
            409,
          );
          journal.recipientProofs = proofs;
        }
        if (action === "topup") await requireVerifiedSpeech();
        if (action === "topup" && !journal.recipientProofs) {
          insist(
            input.publisherProof && serverPublisher,
            "publisher_custody_binding_unavailable",
            503,
          );
          const e = parseEnrollment(journal.prepared.enrollment),
            proofs = [];
          for (const r of initialRecipients(e, policy).filter(
            (r) => r.value > 0n,
          )) {
            if (r.address === e.plan.config.controller)
              proofs.push({
                recipient: r.address,
                signature: journal.controllerSignature,
              });
            else {
              insist(
                r.address === serverPublisher.address,
                "web2_server_publisher_changed",
                409,
              );
              const proof = await input.publisherProof.signEnrollment({
                operationId: hashJson({
                  enrollmentId: e.id,
                  purpose: "publisher-enrollment-proof",
                  custodyBindingDigest: serverPublisher.custodyBindingDigest,
                }),
                prepared: structuredClone(journal.prepared),
              });
              insist(
                proof.recipient === r.address,
                "web2_server_publisher_changed",
                409,
              );
              proofs.push({
                recipient: r.address,
                signature: signature(proof.signature),
              });
            }
          }
          journal.recipientProofs = proofs;
          await save();
        }
        if (action === "topup")
          insist(journal.recipientProofs, "recipient_proofs_required", 409);
        // With a closed registrar this only reads status, and the page waits.
        const reconcileFirstRegistration =
          action === "reconcile" &&
          !ambiguousBefore &&
          journal.observation?.state === "running" &&
          journal.installationCommitment !== null &&
          !journal.enrollment?.operations.some((op) => op.kind === "registration") &&
          (await registrarOpen());
        if (
          reconcileFirstRegistration ||
          (action === "redeem" && !ambiguousBefore && !hasRegistration())
        ) {
          await requireVerifiedSpeech();
        }
        let statusResult: HostedEnrollmentStatus | null = null;
        let waitsForRegistrar = false;
        if (action === "redeem" && ambiguousBefore) {
          let currentStatus: HostedEnrollmentStatus;
          try {
            currentStatus = await client.status(
              journal.prepared,
              journal.controllerSignature,
            );
          } catch (error) {
            statusRecheckFailed = true;
            throw error;
          }
          if (
            registrationOf({ enrollment: currentStatus }) !== undefined ||
            currentStatus.operations.length > 0
          ) {
            statusResult = currentStatus;
          } else {
            recheckedNoRegistration = true;
            alreadyExpiredBeforeRedeem = journal.prepared.expiresAt <= clock();
            // The registrar has no registration and cannot make one now. The
            // owner asked to send it again, so it goes once the registrar opens.
            if (!(await registrarOpen())) {
              statusResult = currentStatus;
              waitsForRegistrar = true;
            }
          }
        }
        if (statusResult !== null) {
          journal.enrollment = statusResult;
          if (!hasRegistration() && !waitsForRegistrar) keepPending = true;
        } else {
          if (action === "redeem" || reconcileFirstRegistration)
            await hosted.requireCurrent();
          journal.revision++;
          // A failed status read cannot settle or hide an earlier unknown effect.
          if (action !== "reconcile" || !journal.pending) journal.pending = action;
          journal.phase = "pending";
          await save();
          if (reconcileFirstRegistration) {
            // This reconcile redeems: store the registration marker first.
            journal.pending = "redeem";
            await save();
          }
          journal.enrollment =
            action === "redeem" || reconcileFirstRegistration
              ? await client.redeem(
                  journal.prepared,
                  journal.controllerSignature,
                  journal.installationCommitment ?? undefined,
                )
              : action === "topup"
                ? await client.topup(
                    journal.prepared,
                    journal.controllerSignature,
                    journal.recipientProofs,
                  )
                : await client.status(
                    journal.prepared,
                    journal.controllerSignature,
                  );
        }
        journal.phase =
          journal.observation?.state === "running"
            ? "running"
            : journal.enrollment.operations.length > 1 &&
                journal.enrollment.operations.every(
                  (o) => o.state === "consumed",
                )
              ? "funded"
              : journal.enrollment.operations.some(
                    (o) => o.kind === "registration" && o.state === "consumed",
                  )
                ? "registered"
                : "pending";
      } else if (action === "publisher-balance-check") {
        exact(body, []);
        const reg = journal.enrollment?.operations.find(
          (op) => op.kind === "registration" && op.state === "consumed",
        );
        const settlementPending = Boolean(
          reg?.receipt &&
            typeof reg.receipt === "object" &&
            "settlementPending" in reg.receipt &&
            (reg.receipt as { settlementPending?: unknown }).settlementPending === true,
        );
        insist(
          journal.request &&
            journal.enrollment &&
            journal.deployment &&
            journal.plan &&
            reg &&
            !settlementPending,
          "safe_registration_required",
          409,
        );
        insist(
          journal.pending === null &&
            !registrationAmbiguous() &&
            !journal.enrollment.operations.some(
              (op) =>
                (op.kind === "registration" && op.state !== "consumed") ||
                (op.kind === "topup" && op.state !== "consumed" && op.state !== "reverted"),
            ),
          "web2_balance_registration_unreconciled",
          409,
        );
        if (input.checkPaidStepBalance) {
          const config = journal.plan.config;
          const payer = (serverPublisher?.address ?? config.publisher) as Hex;
          insist(
            payer.toLowerCase() === config.publisher.toLowerCase(),
            "web2_balance_payer_mismatch",
            409,
          );
          try {
            await input.checkPaidStepBalance({
              role: "publisher",
              payer,
              communityId: config.communityId,
              installationId: config.installationId,
              controller: config.controller,
              publisher: config.publisher,
            });
            publisherFundingShortfall = undefined;
          } catch (error) {
            const shortfall =
              error && typeof error === "object" && "shortfall" in error
                ? (error as {
                    shortfall?: {
                      payer: Hex;
                      chainId: number;
                      minimumWei: string;
                      balanceWei: string;
                    };
                  }).shortfall
                : undefined;
            if (shortfall) {
              publisherFundingShortfall = {
                address: shortfall.payer,
                chainId: shortfall.chainId,
                minimumWei: shortfall.minimumWei,
                balanceWei: shortfall.balanceWei,
              };
            }
            throw error;
          }
        }
        observeOnly = true;
      } else if (action.startsWith("publishing-")) {
        const reg = journal.enrollment?.operations.find(
          (op) => op.kind === "registration" && op.state === "consumed",
        );
        const settlementPending = Boolean(
          reg?.receipt &&
            typeof reg.receipt === "object" &&
            "settlementPending" in reg.receipt &&
            (reg.receipt as { settlementPending?: unknown }).settlementPending === true,
        );
        insist(
          journal.request &&
            journal.enrollment &&
            journal.deployment &&
            journal.plan &&
            reg &&
            !settlementPending,
          "safe_registration_required",
          409,
        );
        if (action !== "publishing-reconcile" && action !== "publishing-renewal-reconcile")
          await requireVerifiedSpeech();
        if (
          input.checkPaidStepBalance &&
          (action === "publishing-prepare" || action === "publishing-attach")
        ) {
          insist(
            journal.pending === null &&
              !registrationAmbiguous() &&
              !journal.enrollment.operations.some(
                (op) =>
                  (op.kind === "registration" && op.state !== "consumed") ||
                  (op.kind === "topup" && op.state !== "consumed" && op.state !== "reverted"),
              ),
            "web2_balance_registration_unreconciled",
            409,
          );
          const config = journal.plan.config;
          const payer = (serverPublisher?.address ?? config.publisher) as Hex;
          insist(
            payer.toLowerCase() === config.publisher.toLowerCase(),
            "web2_balance_payer_mismatch",
            409,
          );
          try {
            await input.checkPaidStepBalance({
              role: "publisher",
              payer,
              communityId: config.communityId,
              installationId: config.installationId,
              controller: config.controller,
              publisher: config.publisher,
            });
            publisherFundingShortfall = undefined;
          } catch (error) {
            const shortfall =
              error && typeof error === "object" && "shortfall" in error
                ? (error as {
                    shortfall?: {
                      payer: Hex;
                      chainId: number;
                      minimumWei: string;
                      balanceWei: string;
                    };
                  }).shortfall
                : undefined;
            if (shortfall) {
              publisherFundingShortfall = {
                address: shortfall.payer,
                chainId: shortfall.chainId,
                minimumWei: shortfall.minimumWei,
                balanceWei: shortfall.balanceWei,
              };
            }
            throw error;
          }
        }
        const draft = enrollmentDraft();
        renewalReply = await publishing.act(action, body, draft);
      } else if (action.startsWith("activation-")) {
        insist(
          journal.request &&
            journal.enrollment &&
            journal.deployment &&
            journal.plan &&
            journal.enrollment.operations.some(
              (op) => op.kind === "registration" && op.state === "consumed",
            ),
          "safe_registration_required",
          409,
        );
        const pub = publishing.snapshot();
        insist(
          !input.publishing || (pub !== null && pub.attached && pub.live),
          "web2_publishing_attachment_required",
          409,
        );
        if (action !== "activation-reconcile") await requireVerifiedSpeech();
        const draft = enrollmentDraft();
        await activation.act(action, body, draft);
        startActivationWatch();
      } else if (
        action === "installation-prepare" ||
        action === "install" ||
        action === "installation-status" ||
        action === "installation-observe"
      ) {
        insist(input.installation, "web2_installation_unavailable", 503);
        exact(
          body,
          action === "install"
            ? Object.hasOwn(body, "installationSignature")
              ? ["planId", "planDigest", "approved", "installationSignature"]
              : ["planId", "planDigest", "approved"]
            : [],
        );
        if (action !== "installation-prepare")
          insist(journal.installPlan, "web2_installation_review_required", 409);
        if (action === "installation-prepare" || action === "install") {
          await requireVerifiedSpeech();
          await hosted.requireCurrent();
        }
        if (!journal.installDraft) journal.installDraft = enrollmentDraft();
        if (!journal.installPlan) {
          journal.revision++;
          journal.pending = "installation-prepare";
          await save();
          const activeStorage = input.mediaStorage?.activeGeneration
            ? await input.mediaStorage.activeGeneration()
            : null;
          if (activeStorage !== null) await pinConfigurationsAgain(activeStorage);
          const proposed = await input.installation.prepare(
            structuredClone(journal.installDraft),
            structuredClone(journal.installationReselection) ?? undefined,
          );
          checkInstallationPlan(proposed, journal.installDraft);
          journal.installPlan = proposed;
          await save();
        }
        const p = journal.installPlan;
        checkInstallationPlan(p, journal.installDraft);
        const selection = { planId: p.planId, planDigest: p.planDigest };
        if (action === "install") {
          insist(
            body.approved === true &&
              body.planId === p.planId &&
              body.planDigest === p.planDigest,
            "web2_installation_review_changed",
            409,
          );
          const supplied = Object.hasOwn(body, "installationSignature")
            ? signature(body.installationSignature)
            : null;
          if (journal.installationCommitment === null)
            insist(supplied, "web2_installation_commitment_required", 409);
          const candidate = parseInstallationPlanCommitment({
            schema: "pirate.web2-installation-plan-commitment/1",
            ...unsignedCommitment(),
            controllerSignature:
              supplied ??
              (journal.installationCommitment as { controllerSignature: Hex })
                .controllerSignature,
          });
          if (journal.installationCommitment !== null)
            insist(
              canonical(candidate) ===
                canonical(journal.installationCommitment),
              "web2_original_authorization_changed",
              409,
            );
          // For the chain-first plan there will be no registrar redemption to
          // verify this approval. Check it before retaining it or starting Linux.
          if (p.summary.registrationTransaction !== null) {
            insist(input.installation.checkRegisteredApproval, "web2_installation_approval_verification_unavailable", 503);
            await input.installation.checkRegisteredApproval(selection, candidate);
          }
          journal.installationCommitment = candidate;
          journal.revision++;
          journal.pending = "install";
          // The operator's approval is part of the pre-effect original. It must
          // be durable before Docker/launcher effects, so a restart during apply
          // reconciles this same installation instead of requesting a new review.
          await save();
        }
        if (action !== "installation-prepare") {
          const observation =
            action === "install"
              ? await input.installation.apply(selection).catch((error) => {
                  if (isInstallationStartTimeout(error))
                    throw new CommunityError(
                      "web2_installation_start_timeout",
                      503,
                    );
                  throw error;
                })
              : await input.installation.status(selection);
          checkObservation(observation, p);
          // An unavailable read cannot disprove the last confirmed running observation.
          if (action !== "install" && observation.state === "unavailable")
            insist(!canReselectInstallation(journal), "web2_installation_readback_unavailable", 503);
          journal.observation = observation;
          const transition = resolveInstallObservationTransition({
            action,
            pending: journal.pending,
            observationState: observation.state,
            ambiguousBefore,
            hasRegistration: hasRegistration(),
          });
          observeOnly = transition.observeOnly;
          uncertainInstall = transition.uncertainInstall;
          if (transition.observeOnly) {
            journal.pending = transition.nextPending;
            if (transition.nextPhase !== null) journal.phase = transition.nextPhase;
          } else {
            if (transition.nextPhase !== null) journal.phase = transition.nextPhase;
            if (
              transition.eligibleForInlineRedeem &&
              (action === "install" || !speechRequired || (await hasVerifiedSpeech())) &&
              // Otherwise the saved approval stays, the page waits, and this
              // same installation registers once the registrar opens.
              (await registrarOpen())
            ) {
              insist(
                journal.prepared &&
                  journal.controllerSignature &&
                  journal.installationCommitment !== null,
                "web2_installation_commitment_required",
                409,
              );
              await hosted.requireCurrent();
              journal.revision++;
              journal.pending = "redeem";
              await save();
              journal.enrollment = await client.redeem(
                journal.prepared,
                journal.controllerSignature,
                journal.installationCommitment,
              );
              journal.phase = "running";
            }
          }
        }
      } else insist(false, "unknown_web2_action", 404);
      // Only an explicit redeem or a recorded registration settles the marker;
      // every observational action that finds none keeps it.
      if (ambiguousBefore && action !== "redeem" && !hasRegistration()) keepPending = true;
      if (!observeOnly) {
        journal.pending = uncertainInstall ? "install" : keepPending ? journal.pending : null;
        if (keepPending) journal.phase = "unknown";
      }
      journal.revision++;
      await save();
      await refreshEnsMirror();
    } catch (refused) {
      if (reopenRequired) throw refused;
      // Preserve the durable choice on an identity or review refusal.
      // Only an uncertain prepare reply needs normal recovery here.
      if (adoptingDraft && !(refused instanceof CommunityError && refused.code === "hosted_acknowledgement_unknown"))
        throw refused;
      let error = refused,
        recovered = false;
      const statusAuthorizationRefused =
        refused instanceof CommunityError &&
        refused.code === "hosted_authorization_refused";
      if (!statusRecheckFailed || statusAuthorizationRefused) {
        try {
          recovered = await recoverApproval(refused, action, {
            skipStatusRead:
              recheckedNoRegistration &&
              (alreadyExpiredBeforeRedeem ||
                (refused instanceof CommunityError &&
                  refused.code === "enrollment_inactive")),
          });
        } catch (unrecovered) {
          error = unrecovered;
        }
      }
      if (
        !recovered &&
        error instanceof CommunityError &&
        error.code === "hosted_authorization_refused"
      ) {
        journal.rejectedAuthorizations.push(
          structuredClone({
            controller: journal.controllerSignature,
            recipients: journal.recipientProofs,
          }),
        );
        journal.controllerSignature = null;
        journal.recipientProofs = null;
        journal.pending = null;
        journal.phase = journal.enrollment ? "registered" : "prepared";
      }
      if (journal.pending) journal.phase = "unknown";
      journal.revision++;
      await save();
      await refreshEnsMirror();
      if (
        !recovered &&
        ((statusRecheckFailed && !statusAuthorizationRefused) ||
          !(
            error instanceof CommunityError &&
            error.code === "hosted_acknowledgement_unknown"
          ))
      )
        throw await withStateWriters(error);
    } finally {
      storageCache = await readStorage().catch(() => storageCache);
      if (input.telegram)
        telegramCache = await input.telegram.read().catch(() => telegramCache);
      if (ingress) await refreshPrimary();
      if (needsRegistrar()) await registrarOpen();
      busy = false;
    }
    const view: Web2ActionView = snapshot();
    if (renewalReply) {
      const grant = view.publishing!.renewal!.selection.grant;
      const now = clock();
      insist(now >= grant.validFrom && now < grant.expiresAt, "owner_grant_outside_window", 403);
      if ("retryDigest" in renewalReply) view.renewalRetry = renewalReply;
      else view.renewalConsent = renewalReply;
    }
    return view;
  }
  const pinRegistered = (plan: ReturnType<typeof parsePlan>) => input.pinConfiguration({
    operationId: plan.commitment,
    uri: plan.uri,
    bytes: new TextEncoder().encode(canonical(plan.config)),
    sha256: hashJson(plan.config),
  });
  async function requirePinAccess() {
    if (journal.primaryDraft) await requireReview();
    else await guardDraft(store.requireCurrentDraft);
  }
  /** Every active bucket must hold the community's own configuration files,
   * and nobody can post while those cannot be read. Already-confirmed files at
   * `generation` are skipped without contacting Filebase. */
  async function pinConfigurationsAgain(generation?: number | null) {
    const docs = await configurationDocuments();
    for (const doc of docs) {
      if (
        generation !== undefined &&
        generation !== null &&
        input.configurationPins &&
        (await input.configurationPins.isConfirmedAt(doc.operationId, generation))
      )
        continue;
      if (journal.primaryDraft !== undefined) await requirePinAccess();
      await input.pinConfiguration(doc);
    }
  }
  // Storage actions never touch the enrollment journal: the vault carries
  // its own immutable generations, so no revision fencing or journal mutation
  // applies. They share the busy serialization so a storage effect cannot
  // interleave with an enrollment effect mid-write.
  async function runStorage(action: string, value: unknown) {
    const body = object(structuredClone(value));
    delete body.revision;
    busy = true;
    let outcome: Web2StorageOutcome;
    try {
      const act = async () => {
        let outcome: Web2StorageOutcome;
        // A pending prepare can outlive the review that allowed its save.
        // Check the vault call itself, then every delayed upload or commit.
        const reviewStorage = journal.primaryDraft !== undefined ? requirePinAccess : undefined;
        if (action === "storage-save" && input.configurationPins) {
          const docs = await configurationDocuments();
          const staged: Array<{
            operationId: Hex;
            uri: string;
            bytes: Uint8Array;
            sha256: Hex;
            result: Awaited<ReturnType<NonNullable<Web2SetupInputs["configurationPins"]>["stageWithToken"]>>;
          }> = [];
          let stagedGeneration = 0;
          if (reviewStorage) await reviewStorage();
          outcome = await storage.act(action, body, {
            beforeCommit: docs.length
              ? async ({ token, generation }) => {
                  staged.length = 0;
                  for (const doc of docs) {
                    if (reviewStorage) await reviewStorage();
                    const result = await input.configurationPins!.stageWithToken(doc, token);
                    staged.push({ ...doc, result });
                  }
                  stagedGeneration = generation;
                  if (reviewStorage) await reviewStorage();
                }
              : reviewStorage,
          });
          if (outcome.state === "saved") {
            if (staged.length && stagedGeneration === outcome.generation) {
              if (reviewStorage) await reviewStorage();
              await input.configurationPins.commitGeneration(staged, outcome.generation);
            } else {
              await pinConfigurationsAgain(outcome.generation);
            }
          }
          storageCache = await readStorage();
        } else {
          if (reviewStorage) await reviewStorage();
          outcome = await storage.act(action, body, reviewStorage ? { beforeCommit: reviewStorage } : undefined);
          storageCache = await readStorage();
          if (outcome.state === "saved") {
            await pinConfigurationsAgain(outcome.generation);
            storageCache = await readStorage();
          } else if (action === "storage-check" && outcome.state === "ok" && storageCache?.configurationMissing) {
            await pinConfigurationsAgain(storageCache.generation);
            storageCache = await readStorage();
          }
        }
        return outcome;
      };
      // A check only reads. If it uploads a missing file, the pin store's own
      // port ends the collector's session for that.
      outcome = input.collectorChange && action !== "storage-check"
        ? await input.collectorChange("storage_changed", act) : await act();
      await refreshEnsMirror();
      if (needsRegistrar()) await registrarOpen();
    } finally {
      storageCache = await readStorage().catch(() => storageCache);
      busy = false;
    }
    // The snapshot is composed only after busy clears: the operator must never
    // receive a completed outcome wrapped in a still-busy view.
    const view: Web2ActionView = Object.assign(snapshot(), { outcome });
    return view;
  }
  async function runSpeech(action: string, value: unknown) {
    const body = object(structuredClone(value));
    delete body.revision;
    busy = true;
    let outcome: Web2SpeechOutcome;
    try {
      outcome = await speech.act(action, body);
      speechCache = await speech.read();
      if (needsRegistrar()) await registrarOpen();
    } finally {
      busy = false;
    }
    const view: Web2ActionView = Object.assign(snapshot(), { outcome });
    return view;
  }
  async function runTelegram(action: string, value: unknown) {
    insist(input.telegram, "web2_telegram_unavailable", 503);
    const telegram = input.telegram;
    const body = object(structuredClone(value));
    delete body.revision;
    busy = true;
    let outcome: Web2TelegramOutcome;
    let refreshed = false;
    try {
      if (action === "telegram-connect" || action === "telegram-check") {
        const liveOrigin =
          journal.request?.origin &&
          journal.observation?.state === "running" &&
          (!input.publishing || Boolean(publishing.snapshot()?.live))
            ? journal.request.origin
            : null;
        insist(liveOrigin, "web2_telegram_origin_required", 409);
        // The setup-only fallback has no service loop. Never let it register
        // a public webhook for a Handshake primary, even on a restored site.
        insist(Boolean(primaryChoice) === Boolean(telegram.startPolling) &&
          (!primaryChoice || liveOrigin === "https://" + primaryChoice.hostname),
          "web2_telegram_delivery_unavailable", 503);
        outcome = await telegram.act(action, body, { origin: liveOrigin });
      } else {
        outcome = await telegram.act(action, body, {
          origin: journal.request?.origin ?? null,
        });
      }
      telegramCache = await telegram.read();
      refreshed = true;
    } finally {
      if (!refreshed)
        telegramCache = await telegram.read().catch(() => telegramCache);
      busy = false;
    }
    const view: Web2ActionView = Object.assign(snapshot(), { outcome });
    return view;
  }
  async function runEnsMirror(action: string, value: unknown) {
    insist(
      input.ensMirror && !input.hostedOrigin && !journal.hostedOrigin,
      "web2_ens_mirror_unavailable",
      503,
    );
    const ensMirror = input.ensMirror;
    const body = object(structuredClone(value));
    delete body.revision;
    busy = true;
    let outcome: Web2EnsMirrorOutcome;
    try {
      const selection = ensMirrorSelection();
      insist(
        selection &&
          journal.observation?.state === "running" &&
          (!input.publishing || Boolean(publishing.snapshot()?.live)),
        "web2_ens_mirror_live_community_required",
        409,
      );
      outcome = await ensMirror.act(action, body, selection);
      ensMirrorTurn++;
      ensMirrorCache = await ensMirror.readAfterAction(ensMirrorCache, selection, outcome);
    } finally {
      busy = false;
    }
    const view: Web2ActionView = Object.assign(snapshot(), { outcome });
    return view;
  }
  // DNS actions never touch the enrollment journal: the DNS module carries
  // its own journaled proof state, and verification must be possible before
  // any wallet connection or enrollment preparation. They share the busy
  // serialization for the same reason storage actions do.
  async function runDns(action: string, value: unknown) {
    insist(input.dns, "web2_dns_unavailable", 503);
    const dns = input.dns;
    const body = object(structuredClone(value));
    delete body.revision;
    busy = true;
    try {
      insist(!journal.hostedOrigin, "web2_original_selection_changed", 409);
      if (action === "dns-clear") {
        insist(!journal.request && journal.phase === "empty", "web2_original_selection_changed", 409);
        insist(object(value).revision === journal.revision, "web2_revision_changed", 409);
        exact(body, ["hostname", "challenge"]);
        await dns.clear(body.hostname, body.challenge);
      } else if (action === "dns-select") await dns.select(body);
      else if (action === "dns-check") await dns.check();
      else throw new CommunityError("web2_action_unknown", 400);
    } finally {
      busy = false;
    }
    return snapshot();
  }
  // Handshake zone check is strictly read-only and never modifies any journal.
  async function runHandshakeCheck(value: unknown): Promise<Web2ActionView> {
    insist(input.handshake, "web2_handshake_unavailable", 409);
    const body = object(structuredClone(value));
    delete body.revision;
    exact(body, []);
    busy = true;
    let result: Web2HandshakeCheckResult;
    try {
      result = await checkHandshakeRecords(input.handshake, handshakeResolver, clock);
      handshakeCheckCache = result;
    } finally {
      busy = false;
    }
    const outcome: Web2HandshakeOutcome = { action: "handshake-check", ...result };
    return Object.assign(snapshot(), { outcome });
  }
  async function readBoundedUtf8(response: Response, maxBytes: number): Promise<string> {
    if (!response.body) throw new CommunityError("web2_signing_unavailable", 503);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new CommunityError("web2_signing_unavailable", 503);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    insist(total > 0, "web2_signing_unavailable", 503);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
  async function defaultCheckSigningOrigin(probe: { signingOrigin: string; openerOrigin: string }) {
    const origin = httpsOrigin(probe.signingOrigin);
    const opener = loopbackSigningOpener(probe.openerOrigin);
    const sendProbe = input.signingPreflightTransport ?? globalThis.fetch;
    const manifestRes = await sendProbe(`${origin}${OPERATOR_SIGNING_MANIFEST_PATH}`, {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (manifestRes.status !== 200) {
      await manifestRes.body?.cancel().catch(() => {});
      throw new CommunityError("web2_signing_unavailable", 503);
    }
    const manifestText = await readBoundedUtf8(manifestRes, 65_536);
    const manifest = parseOperatorSigningManifest(JSON.parse(manifestText));
    insist(
      manifest.schema === OPERATOR_SIGNING_MANIFEST_SCHEMA &&
        manifest.origin === origin &&
        SUPPORTED_SIGNING_PURPOSES.every((purpose) => manifest.supportedPurposes.includes(purpose)),
      "web2_signing_unavailable",
      503,
    );
    // When signed host inputs carry an exact helper closure digest, pin it here;
    // otherwise no Wizard pin exists and J9 provisioning preflight verifies the release.
    if (input.signingClosureSha256 !== undefined) {
      insist(
        manifest.closureSha256.toLowerCase() === input.signingClosureSha256.toLowerCase(),
        "web2_signing_unavailable",
        503,
      );
    }
    const htmlRes = await sendProbe(
      `${origin}/operator-signing?openerOrigin=${encodeURIComponent(opener)}`,
      {
        method: "GET",
        redirect: "error",
        headers: { accept: "text/html" },
        signal: AbortSignal.timeout(5_000),
      },
    );
    try {
      const contentType = (htmlRes.headers.get("content-type") ?? "").toLowerCase();
      insist(htmlRes.status === 200 && contentType.includes("text/html"), "web2_signing_unavailable", 503);
    } finally {
      await htmlRes.body?.cancel().catch(() => {});
    }
  }
  async function runSigningPreflight(value: unknown) {
    const body = object(structuredClone(value));
    delete body.revision;
    exact(body, ["openerOrigin"]);
    insist(signingOrigin !== null, "web2_signing_unavailable", 503);
    let openerOrigin: string;
    try {
      openerOrigin = loopbackSigningOpener(String(body.openerOrigin));
    } catch {
      throw new CommunityError("web2_signing_unavailable", 503);
    }
    // The browser offers Connect wallet only after this preflight passes.
    requireSignInOrigin();
    await requireActivationCommunity();
    await preflightStateStorage();
    try {
      await (input.checkSigningOrigin ?? defaultCheckSigningOrigin)({
        signingOrigin,
        openerOrigin,
      });
    } catch {
      throw new CommunityError("web2_signing_unavailable", 503);
    }
    return snapshot();
  }
  const sendAction = (action: string, value: unknown) => {
    if (reopenRequired) return Promise.reject(new CommunityError("web2_original_unreadable", 503));
    if (action !== "prepare" && hasPrimaryChoice(action, value))
      return Promise.reject(new CommunityError("invalid_fields"));
    if (paused() && action !== "identity-save" && action !== "selection-clear")
      return Promise.reject(new CommunityError("web2_primary_review_required", 409));
    if (action === "signing-preflight") return runSigningPreflight(value);
    if (busy)
      return Promise.reject(new CommunityError("web2_revision_changed", 409));
    const dispatch = () => action === "installation-reselect" ? reselectInstallation(value) : action.startsWith("storage-")
      ? runStorage(action, value)
      : action.startsWith("speech-")
        ? runSpeech(action, value)
        : action.startsWith("telegram-")
          ? runTelegram(action, value)
          : action.startsWith("dns-")
            ? runDns(action, value)
            : action === "handshake-check"
              ? runHandshakeCheck(value)
              : action.startsWith("ens-")
                ? runEnsMirror(action, value)
                : run(action, value);
    // Reserve the directory before checking the durable value. Keep it
    // through dispatch, including callbacks, recovery saves and final sync.
    // A stale original fails outside the action's recovery catch.
    const task = planning || journal.primaryDraft !== undefined
      ? store.withDraftAccess(async () => {
          busy = true;
          try { await guardDraft(store.requireCurrentDraft); }
          finally { busy = false; }
          return dispatch();
        })
      : dispatch();
    active = task.catch(() => {});
    return task;
  };
  if (ingress) {
    const pending = replacement();
    primaryWatch.schedule(pending?.pending() ? pending.delay() : opening ? 1500 : undefined);
  }
  return {
    snapshot,
    // Private host readback only. The callback runs under the same writer
    // fence as Clear. Never send the plan or its digest to the browser.
    async withPrimaryDraft<T>(revision: number, consume: (draft: PrimaryDraft) => Promise<T>) {
      insist(planning && !journal.request && !reopenRequired && !busy && revision === journal.revision,
        "web2_revision_changed", 409);
      busy = true;
      const readingDraft = store.withDraftAccess(async () => {
        await planning.authorizeReadback();
        return consume(structuredClone(await checkedDraft()));
      });
      active = readingDraft.catch(() => {});
      try { return await readingDraft; }
      finally { busy = false; }
    },
    refreshPublishingDelivery,
    refreshRegistrationService,
    refreshPostingWallet,
    refreshPostRoom,
    refreshBackupCopy,
    refreshTelegram,
    refreshSpeech,
    snapshotWithTime() {
      const serverTimeSeconds = clock();
      return { view: snapshot(serverTimeSeconds), serverTimeSeconds };
    },
    publishingAttachment: publishing.attachment,
    send: sendAction,
    async sendWithTime(action: string, value: unknown) {
      if (!requiresPrimaryChoice(action) && !hasPrimaryChoice(action, value)) await refreshPublishingDelivery();
      const view = await sendAction(action, value);
      return { view, serverTimeSeconds: snapshotTimes.get(view) ?? clock() };
    },
    async settled() {
      primaryWatch.stop();
      settlement.stop();
      activationWatch.stop();
      await reading?.catch(() => {});
      await active;
    },
  };
}
export type Web2Setup = Awaited<ReturnType<typeof createWeb2Setup>>;
