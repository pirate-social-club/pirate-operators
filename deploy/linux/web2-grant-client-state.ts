/** Private durable state, host binding checks, and post-activation verification
 * for the first publishing grant client. Uses one pinned service issuer
 * (serviceTrust === managedInputsTrust), no out-of-band Allocation file, an
 * exact 315,360,000-second ten-year term joined to review, and immutable replay.
 * Never accepts paths, authority, or credentials from browser input. */
import { lstat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { Hex } from "viem";
import { canonical, exact, hashJson, insist, object } from "../../packages/community/common.ts";
import { assertDeployment, parsePlan, parsePolicyDocument, policyHash } from "../../packages/community/hosted-enrollment.ts";
import { ownerAuthorizationRecord, type SignedOwnerAuthorization } from "../../packages/community/owner-authorization-typed-data.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import type { LinuxWeb2Draft } from "../../packages/community-setup/linux-web2-profile.ts";
import { managedDigest, managedGrantScope } from "../../packages/release/managed-publishing-admission.ts";
import { validateOwnerGrant, type OwnerBudgetGrant } from "../../packages/release/owner-grant.ts";
import { privateDirectory } from "./backend-state.ts";
import { readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { validateAttendedGate, type AttendedReceiver } from "./web2-attended-import.ts";
import {
  assertTenYearPublishingWindow,
  checkedFirstGrantDelivery,
  checkedFirstGrantOffer,
  consentForSelection,
  TEN_YEAR_OWNER_WINDOW_SECONDS,
  verifyFirstGrantDeliveryReceipt,
  type ExpectedFirstGrant,
  type GrantDelivery,
  type GrantOffer,
  type ReviewedPublishingWindow,
} from "./web2-grant-contract.ts";
import { remember } from "./web2-managed-record.ts";
import type { InstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import { web2NetworkByChainId } from "./web2-network-profile.ts";
import type { ConfiguredGrantSelection, Web2PublishingAttachment } from "./web2-operator-inputs.ts";
import { authenticateHostManagedInputs } from "./web2-production-bootstrap.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import { configuredGrantSelection, publishingAttachment } from "./web2-publishing-attachment.ts";
import { collectorForPolicy, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

type Web2CommunityConfig = LinuxWeb2Draft["configuration"];

export interface GrantClientHost {
  bindingPolicy: Web2RuntimeBindingPolicy;
  managedInputsTrust: TrustAnchor;
  policy: ReturnType<typeof parsePolicyDocument>;
}

export interface GrantClientInstallation {
  draft: LinuxWeb2Draft;
  transactionHash: Hex;
  planDigest: string;
}

export interface InstalledActivationEvidence {
  activationRecord: SignedRecord<unknown>;
  hostTrust: TrustAnchor;
  plan: Pick<Web2InstallPlan, "installationId" | "generation" | "planId" | "draft">;
  successor?: {
    revision: number;
    configuration: Web2CommunityConfig;
    installedManagedInputs?: SignedRecord<InstalledWeb2ManagedServiceInputs>;
  };
}

export interface SavedOffer {
  schema: "pirate.web2-grant-offer/1";
  installationId: string;
  communityId: Hex;
  commitment: Hex;
  requestDigest: Hex;
  selection: ConfiguredGrantSelection;
}

export interface SavedConsent {
  schema: "pirate.web2-grant-consent/1";
  installationId: string;
  communityId: Hex;
  commitment: Hex;
  requestDigest: Hex;
  signed: SignedOwnerAuthorization;
}

export interface SavedDeliveryPin {
  schema: "pirate.web2-grant-delivery-pin/1";
  installationId: string;
  communityId: Hex;
  commitment: Hex;
  sealDigest: Hex;
  handbackDigest: Hex;
}

export interface DeliveryReceipt {
  commitment: Hex;
  sealDigest: Hex;
  handbackDigest: Hex;
  recordDigest: Hex;
  credentialDigest: Hex;
}

export type PublicGrantStatus =
  | "waiting"
  | "offered"
  | "consented"
  | "staged"
  | "imported"
  | "activated";

export interface PublicGrantView {
  status: PublicGrantStatus;
  terms?: OwnerBudgetGrant;
  requestDigest?: Hex;
}

export interface PinnedGrantContext {
  stateDirectory: string;
  managedInputsFile: string;
  pinnedOrigin: string;
  expected: ExpectedFirstGrant;
  host: GrantClientHost;
  installation: GrantClientInstallation;
}

const STATE_BOUND = 16 * 1024 ** 2;

export const statePaths = (dir: string) => ({
  offer: join(dir, "offer.json"),
  consent: join(dir, "consent.json"),
  packet: join(dir, "delivery-packet.json"),
  receiver: join(dir, "delivery-receiver.json"),
  pin: join(dir, "delivery-pin.json"),
  receipt: join(dir, "receipt.json"),
});

export async function fileExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function normalizePinnedHttpsOrigin(raw: string): string {
  insist(typeof raw === "string" && raw.length > 0 && raw.length <= 2048, "grant_origin_invalid", 409);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    insist(false, "grant_origin_invalid", 409);
  }
  insist(
    parsed.protocol === "https:" &&
      parsed.origin === raw &&
      !parsed.username &&
      !parsed.password,
    "grant_origin_invalid",
    409,
  );
  return parsed.origin;
}

export async function verifyPinnedGrantContext(input: {
  stateDirectory: string;
  managedInputsFile: string;
  pinnedOrigin: string;
  credentialSha256: Hex;
  reviewedWindow: ReviewedPublishingWindow;
  host: GrantClientHost;
  installation: GrantClientInstallation;
  now?: () => number;
}): Promise<PinnedGrantContext> {
  const { stateDirectory, managedInputsFile, host, installation } = input;
  insist(
    typeof stateDirectory === "string" &&
      isAbsolute(stateDirectory) &&
      resolve(stateDirectory) === stateDirectory &&
      stateDirectory !== "/",
    "grant_state_directory_invalid",
    409,
  );
  await privateDirectory(stateDirectory);

  const pinnedOrigin = normalizePinnedHttpsOrigin(input.pinnedOrigin);
  const serviceTrust = structuredClone(host.managedInputsTrust);
  exact(object(serviceTrust), ["keyId", "spki"]);
  await validateAttendedGate({ managedInputsFile, inputsTrust: serviceTrust });

  const { bindingPolicy, policy } = host;
  const custody = bindingPolicy.publisherCustody;
  const { draft, transactionHash, planDigest } = installation;
  const config = draft.configuration;
  const network = web2NetworkByChainId(draft.deployment.directoryProfile.chainId);
  const credentialSha256 = managedDigest(input.credentialSha256);
  const reviewedWindow = assertTenYearPublishingWindow(
    input.reviewedWindow,
    (input.now ?? (() => Math.floor(Date.now() / 1000)))(),
  );

  insist(
    bindingPolicy.generation === 1 &&
      Boolean(custody) &&
      /^[0-9a-f]{64}$/.test(planDigest) &&
      /^0x[0-9a-fA-F]{64}$/.test(transactionHash) &&
      draft.deployment.managedOrigin === pinnedOrigin &&
      policy.deployment.chainId === network.chainId &&
      draft.origin === bindingPolicy.origin &&
      config.publisher.toLowerCase() !== config.controller.toLowerCase() &&
      (bindingPolicy.graph?.allowedOrigins === undefined ||
        bindingPolicy.graph.allowedOrigins.includes(pinnedOrigin)) &&
      (bindingPolicy.preassignedCommunityKey === undefined ||
        bindingPolicy.preassignedCommunityKey === config.communityKey) &&
      custody!.keyReference === "publisher" &&
      custody!.generation === 1 &&
      custody!.publisher.toLowerCase() === config.publisher.toLowerCase(),
    "grant_context_invalid",
    409,
  );

  const scope = managedGrantScope({
    schema: "pirate.web2-owner-grant-scope/1",
    chainId: network.chainId,
    enrollmentId: draft.enrollment.enrollmentId,
    communityId: config.communityId,
    installationId: config.installationId,
    hostInstallationId: bindingPolicy.installationId,
    origin: draft.origin,
    controller: config.controller,
    ownerWallet: config.controller,
    publisher: config.publisher,
    postsContract: config.postsContract,
    policy: config.policies.admission,
    deploymentDigest: hashJson(draft.deployment),
  });

  const custodyBase = {
    keyReference: "publisher" as const,
    generation: 1 as const,
    installationId: bindingPolicy.installationId,
    publisher: scope.publisher,
  };
  const expectedCustody = {
    ...custodyBase,
    custodyBindingDigest: hashJson(custodyBase),
  };
  const expectCollector = Boolean(collectorForPolicy(bindingPolicy));

  const expected: ExpectedFirstGrant = {
    scope,
    deployment: structuredClone(draft.deployment),
    configurationSha256: hashJson(config),
    transactionHash: transactionHash.toLowerCase() as Hex,
    policyHash: policyHash(policy),
    planDigest,
    custody: expectedCustody,
    credential: {
      keyReference: "service-auth",
      generation: 1,
      sha256: credentialSha256,
    },
    serviceTrust,
    reviewedWindow,
    expectCollector,
  };

  return {
    stateDirectory,
    managedInputsFile,
    pinnedOrigin,
    expected,
    host,
    installation,
  };
}

export function projectPublicTerms(grant: OwnerBudgetGrant): OwnerBudgetGrant {
  return validateOwnerGrant(structuredClone(grant));
}

export async function loadSavedOffer(
  ctx: PinnedGrantContext,
  opts: { requireActiveTime?: number } = {},
): Promise<SavedOffer | undefined> {
  const path = statePaths(ctx.stateDirectory).offer;
  if (!(await fileExists(path))) return undefined;
  const saved = await readPrivateJSON<SavedOffer>(path, STATE_BOUND);
  exact(object(saved), ["schema", "installationId", "communityId", "commitment", "requestDigest", "selection"]);
  insist(
    saved.schema === "pirate.web2-grant-offer/1" &&
      saved.installationId === ctx.expected.scope.hostInstallationId &&
      saved.communityId === ctx.expected.scope.communityId,
    "grant_offer_changed",
    409,
  );
  if (opts.requireActiveTime !== undefined) {
    checkedFirstGrantOffer(
      { selection: saved.selection, commitment: saved.commitment, requestDigest: saved.requestDigest },
      ctx.expected,
      opts.requireActiveTime,
    );
  } else {
    const selection = configuredGrantSelection(saved.selection, managedGrantScope(ctx.expected.scope));
    const expectedConsent = consentForSelection(
      selection,
      ctx.expected.deployment.directoryProfile.directory,
    );
    insist(
      selection.admissionReference === "initial:" + managedDigest(saved.commitment) &&
        saved.requestDigest === expectedConsent.requestDigest &&
        selection.grant.validFrom === ctx.expected.reviewedWindow.validFrom &&
        selection.grant.expiresAt === ctx.expected.reviewedWindow.expiresAt &&
        selection.grant.expiresAt - selection.grant.validFrom === TEN_YEAR_OWNER_WINDOW_SECONDS &&
        !selection.grant.earlySupersession,
      "grant_offer_changed",
      409,
    );
  }
  return saved;
}

export async function saveOffer(ctx: PinnedGrantContext, offer: GrantOffer): Promise<SavedOffer> {
  const existing = await loadSavedOffer(ctx);
  if (existing) {
    insist(
      existing.commitment === offer.commitment &&
        existing.requestDigest === offer.requestDigest &&
        canonical(existing.selection) === canonical(offer.selection),
      "grant_offer_changed",
      409,
    );
    return existing;
  }
  const saved: SavedOffer = {
    schema: "pirate.web2-grant-offer/1",
    installationId: ctx.expected.scope.hostInstallationId,
    communityId: ctx.expected.scope.communityId,
    commitment: offer.commitment,
    requestDigest: offer.requestDigest,
    selection: offer.selection,
  };
  await remember(statePaths(ctx.stateDirectory).offer, saved);
  return saved;
}

export async function loadSavedConsent(
  ctx: PinnedGrantContext,
  offer?: SavedOffer,
): Promise<SavedConsent | undefined> {
  const path = statePaths(ctx.stateDirectory).consent;
  if (!(await fileExists(path))) return undefined;
  const saved = await readPrivateJSON<SavedConsent>(path, STATE_BOUND);
  exact(object(saved), ["schema", "installationId", "communityId", "commitment", "requestDigest", "signed"]);
  const signed = ownerAuthorizationRecord(saved.signed);
  const pinnedOffer = offer ?? (await loadSavedOffer(ctx));
  insist(pinnedOffer, "grant_offer_required", 409);
  const expectedConsent = consentForSelection(
    pinnedOffer.selection,
    ctx.expected.deployment.directoryProfile.directory,
  );
  insist(
    saved.schema === "pirate.web2-grant-consent/1" &&
      saved.installationId === ctx.expected.scope.hostInstallationId &&
      saved.communityId === ctx.expected.scope.communityId &&
      saved.commitment === pinnedOffer.commitment &&
      saved.requestDigest === pinnedOffer.requestDigest &&
      saved.requestDigest === expectedConsent.requestDigest &&
      canonical(signed.authorization) === canonical(expectedConsent.authorization) &&
      canonical(signed) === canonical(saved.signed),
    "grant_consent_changed",
    409,
  );
  return saved;
}

export async function saveConsent(
  ctx: PinnedGrantContext,
  offer: SavedOffer,
  signed: SignedOwnerAuthorization,
): Promise<SavedConsent> {
  const existing = await loadSavedConsent(ctx, offer);
  if (existing) {
    insist(canonical(existing.signed) === canonical(signed), "grant_consent_conflict", 409);
    return existing;
  }
  const consent: SavedConsent = {
    schema: "pirate.web2-grant-consent/1",
    installationId: ctx.expected.scope.hostInstallationId,
    communityId: ctx.expected.scope.communityId,
    commitment: offer.commitment,
    requestDigest: offer.requestDigest,
    signed,
  };
  await remember(statePaths(ctx.stateDirectory).consent, consent);
  return consent;
}

export interface PinnedDeliveryState {
  pin: SavedDeliveryPin;
  delivery: GrantDelivery;
  receiver: AttendedReceiver;
}

export async function loadPinnedDelivery(
  ctx: PinnedGrantContext,
  opts: { requireActiveTime?: number; offer?: SavedOffer } = {},
): Promise<PinnedDeliveryState | undefined> {
  const paths = statePaths(ctx.stateDirectory);
  const [hasPin, hasPacket, hasReceiver] = await Promise.all([
    fileExists(paths.pin),
    fileExists(paths.packet),
    fileExists(paths.receiver),
  ]);
  if (!hasPin && !hasPacket && !hasReceiver) return undefined;
  insist(hasPin && hasPacket && hasReceiver, "grant_delivery_inconsistent", 409);

  const pin = await readPrivateJSON<SavedDeliveryPin>(paths.pin, STATE_BOUND);
  exact(object(pin), ["schema", "installationId", "communityId", "commitment", "sealDigest", "handbackDigest"]);
  const packet = await readPrivateJSON<GrantDelivery["packet"]>(paths.packet, STATE_BOUND);
  const receiver = await readPrivateJSON<AttendedReceiver>(paths.receiver, STATE_BOUND);
  const delivery: GrantDelivery = { packet, sealDigest: pin.sealDigest };
  const offer = opts.offer ?? (await loadSavedOffer(ctx));
  insist(offer, "grant_offer_required", 409);

  insist(
    pin.schema === "pirate.web2-grant-delivery-pin/1" &&
      pin.installationId === ctx.expected.scope.hostInstallationId &&
      pin.communityId === ctx.expected.scope.communityId &&
      pin.commitment === offer.commitment &&
      managedDigest(pin.sealDigest) === hashJson(packet) &&
      managedDigest(pin.handbackDigest) === hashJson(receiver) &&
      receiver.managedInputsFile === ctx.managedInputsFile,
    "grant_delivery_changed",
    409,
  );

  if (opts.requireActiveTime !== undefined) {
    const expectedReceiver = checkedFirstGrantDelivery(
      delivery,
      { selection: offer.selection, commitment: offer.commitment, requestDigest: offer.requestDigest },
      ctx.expected,
      ctx.host.policy,
      opts.requireActiveTime,
    );
    insist(
      canonical(receiver) === canonical({ ...expectedReceiver, managedInputsFile: ctx.managedInputsFile }),
      "grant_delivery_changed",
      409,
    );
  } else {
    verifyHistoricalDeliveryStructure(ctx, offer, delivery, receiver);
  }
  const { requireOriginal } = authenticateHostManagedInputs(packet.record, ctx.host);
  requireOriginal({ draft: ctx.installation.draft, transactionHash: ctx.installation.transactionHash });
  return { pin, delivery, receiver };
}

function verifyHistoricalDeliveryStructure(
  ctx: PinnedGrantContext,
  offer: SavedOffer,
  delivery: GrantDelivery,
  receiver: AttendedReceiver,
) {
  const { packet, sealDigest } = delivery;
  exact(object(packet), ["commitment", "initialized", "record"]);
  exact(object(packet.record), ["schema", "keyId", "body", "signature"]);
  const { body } = authenticateHostManagedInputs(packet.record, ctx.host);
  const r = body.registration.body;
  const plan = parsePlan(r.registrationOriginal.plan);
  assertDeployment(ctx.host.policy, plan);
  const expectedReceiver: AttendedReceiver = {
    schema: "pirate.attended-managed-import/1",
    inputsTrust: ctx.expected.serviceTrust,
    installationId: ctx.expected.scope.hostInstallationId,
    planDigest: ctx.expected.planDigest,
    registrationHash: ctx.expected.transactionHash,
    credential: ctx.expected.credential,
    sealDigest,
    managedInputsFile: ctx.managedInputsFile,
  };
  insist(
    packet.commitment === offer.commitment &&
      hashJson(packet) === sealDigest &&
      canonical(body.serviceTrust) === canonical(ctx.expected.serviceTrust) &&
      body.managedProfileGeneration === 1 &&
      Object.hasOwn(body, "collector") === ctx.expected.expectCollector &&
      r.admissionReference === offer.selection.admissionReference &&
      r.registrationOriginal.transactionHash === ctx.expected.transactionHash &&
      r.configurationSha256 === ctx.expected.configurationSha256 &&
      canonical(r.scope) === canonical(ctx.expected.scope) &&
      canonical(r.deployment) === canonical(ctx.expected.deployment) &&
      canonical(r.custody) === canonical(ctx.expected.custody) &&
      canonical(r.credential) === canonical(ctx.expected.credential) &&
      r.grant.validFrom === ctx.expected.reviewedWindow.validFrom &&
      r.grant.expiresAt === ctx.expected.reviewedWindow.expiresAt &&
      r.grant.expiresAt - r.grant.validFrom === TEN_YEAR_OWNER_WINDOW_SECONDS &&
      canonical(r.grant) === canonical(offer.selection.grant) &&
      canonical(receiver) === canonical(expectedReceiver),
    "grant_delivery_changed",
    409,
  );
}

export async function savePinnedDelivery(
  ctx: PinnedGrantContext,
  offer: SavedOffer,
  delivery: GrantDelivery,
  receiver: AttendedReceiver,
): Promise<PinnedDeliveryState> {
  const existing = await loadPinnedDelivery(ctx, { offer });
  if (existing) {
    insist(
      existing.pin.sealDigest === delivery.sealDigest &&
        existing.pin.handbackDigest === hashJson(receiver) &&
        canonical(existing.delivery) === canonical(delivery) &&
        canonical(existing.receiver) === canonical(receiver),
      "grant_delivery_changed",
      409,
    );
    return existing;
  }
  const pin: SavedDeliveryPin = {
    schema: "pirate.web2-grant-delivery-pin/1",
    installationId: ctx.expected.scope.hostInstallationId,
    communityId: ctx.expected.scope.communityId,
    commitment: offer.commitment,
    sealDigest: delivery.sealDigest,
    handbackDigest: hashJson(receiver),
  };
  const paths = statePaths(ctx.stateDirectory);
  await remember(paths.packet, delivery.packet);
  await remember(paths.receiver, receiver);
  await remember(paths.pin, pin);
  return { pin, delivery, receiver };
}

export async function loadSavedReceipt(
  ctx: PinnedGrantContext,
  pinned: PinnedDeliveryState,
): Promise<DeliveryReceipt | undefined> {
  const path = statePaths(ctx.stateDirectory).receipt;
  if (!(await fileExists(path))) return undefined;
  const receipt = await readPrivateJSON<DeliveryReceipt>(path, STATE_BOUND);
  verifyFirstGrantDeliveryReceipt(receipt, pinned.delivery, pinned.receiver, pinned.pin.handbackDigest);
  return receipt;
}

export async function saveReceipt(
  ctx: PinnedGrantContext,
  pinned: PinnedDeliveryState,
  receipt: unknown,
): Promise<DeliveryReceipt> {
  verifyFirstGrantDeliveryReceipt(receipt, pinned.delivery, pinned.receiver, pinned.pin.handbackDigest);
  const validated = receipt as DeliveryReceipt;
  await remember(statePaths(ctx.stateDirectory).receipt, validated);
  return validated;
}

export async function verifyInstalledReceiptAndActivation(
  ctx: PinnedGrantContext,
  activationEvidence: InstalledActivationEvidence,
): Promise<{
  offer: SavedOffer;
  consent: SavedConsent;
  pinned: PinnedDeliveryState;
  receipt: DeliveryReceipt;
}> {
  const offer = await loadSavedOffer(ctx);
  const consent = await loadSavedConsent(ctx, offer);
  const pinned = await loadPinnedDelivery(ctx, { offer });
  insist(offer && consent && pinned, "grant_receipt_missing", 409);
  const receipt = await loadSavedReceipt(ctx, pinned);
  insist(receipt, "grant_receipt_missing", 409);

  const { activationRecord, hostTrust, plan, successor } = activationEvidence;
  exact(object(hostTrust), ["keyId", "spki"]);
  exact(object(activationRecord), ["schema", "keyId", "body", "signature"]);
  insist(
    plan.installationId === ctx.expected.scope.hostInstallationId && plan.generation === 1,
    "grant_activation_identity_changed",
    409,
  );
  const verifiedActivation = web2PublishingActivationBody(
    verifyRecord(activationRecord, hostTrust),
    plan,
  );
  const attachment = publishingAttachment(verifiedActivation.attachment);
  insist(
    canonical(attachment.selection) === canonical(offer.selection) &&
      canonical(attachment.authorization) === canonical(consent.signed) &&
      attachment.custodyBindingDigest === ctx.expected.custody.custodyBindingDigest,
    "grant_activation_identity_changed",
    409,
  );

  insist(await fileExists(ctx.managedInputsFile), "grant_installed_inputs_missing", 409);
  const installed = await readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(
    ctx.managedInputsFile,
    STATE_BOUND,
  );
  const { body: installedBody, requireOriginal } = authenticateHostManagedInputs(installed, ctx.host);
  if (hashJson(installed) === receipt.recordDigest) {
    requireOriginal({ draft: ctx.installation.draft, transactionHash: ctx.installation.transactionHash }, attachment);
  } else {
    requireOriginal({ draft: ctx.installation.draft, transactionHash: ctx.installation.transactionHash });
    insist(
      Boolean(successor?.installedManagedInputs) &&
        canonical(installed) === canonical(successor!.installedManagedInputs) &&
        canonical(installedBody.registration.body.scope) === canonical(ctx.expected.scope) &&
        canonical(installedBody.registration.body.custody) === canonical(ctx.expected.custody) &&
        canonical(installedBody.registration.body.credential) === canonical(ctx.expected.credential) &&
        canonical(installedBody.serviceTrust) === canonical(ctx.expected.serviceTrust),
      "grant_installed_inputs_changed",
      409,
    );
  }

  if (successor) {
    const orig = ctx.installation.draft.configuration;
    const next = successor.configuration;
    insist(
      Number.isSafeInteger(successor.revision) &&
        successor.revision > 1 &&
        next.communityId === orig.communityId &&
        next.installationId === orig.installationId &&
        next.controller === orig.controller &&
        next.publisher === orig.publisher &&
        next.app.origin === orig.app.origin &&
        canonical(next.policies.admission) === canonical(orig.policies.admission),
      "grant_successor_identity_changed",
      409,
    );
  }

  return { offer, consent, pinned, receipt };
}

export function verifyAttachmentMatchesOffer(
  ctx: PinnedGrantContext,
  offer: SavedOffer,
  consent: SavedConsent,
  attachment: Web2PublishingAttachment,
): Web2PublishingAttachment {
  const checked = publishingAttachment(attachment);
  insist(
    canonical(checked.selection) === canonical(offer.selection) &&
      canonical(checked.authorization) === canonical(consent.signed) &&
      checked.custodyBindingDigest === ctx.expected.custody.custodyBindingDigest,
    "grant_attachment_changed",
    409,
  );
  return checked;
}
