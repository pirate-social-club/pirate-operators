/** Installed server-only adapters. No browser JSON, raw-key output, arbitrary
 * signing payload or provisioning/rotation side effect enters these ports. */
import { canonical, CommunityError, exact, hashJson, hashText, insist, object, text } from "../../packages/community/common.ts";
import { collectorSelector, type CollectorRevisions } from "../../packages/recognition/collector-selection.ts";
import { parsePlan, parsePolicyDocument } from "../../packages/community/hosted-enrollment.ts";
import { authenticatedManagedRegistration, managedDigest, selectionFor, type ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import {
  isValidGrantWindowOrder,
  requireOwnerGrantTime,
  verifyOwnerEarlySupersessionPermit,
} from "../../packages/release/owner-grant.ts";
import { configuredGrantSelection, requireGrantObservation } from "./web2-publishing-attachment.ts";
import { createWeb2PublisherProofSigner } from "./web2-publisher-proof.ts";
import { readCanonicalBytes } from "../../packages/recognition/canonical-protocol.ts";
import { signRecord, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { createManagedKeyClient } from "./managed-key-channel.ts";
import type { OperationLease } from "./backend-state.ts";
import type { ManagedOwnerGrantPort, PublisherProofSigner, GrantAttachmentObservation } from "./web2-operator-inputs.ts";
import { address } from "../../packages/community/manifest-core.ts";

type KeyChannel = Pick<Awaited<ReturnType<typeof createManagedKeyClient>>, "withKey" | "withSecret">;
export interface InstalledWeb2ManagedServiceInputs {
  schema: "pirate.linux-web2-managed-service-inputs/1";
  installationId: string;
  serviceTrust: TrustAnchor;
  registration: SignedRecord<ManagedPublishingRegistration>;
  publisherPolicy: unknown;
  collector?: CollectorRevisions;
  /** Exact managed service profile hash, when provisioning carries it. */
  managedProfileHash?: string;
  managedProfileGeneration?: number;
}
type CollectorRoute = Pick<Parameters<typeof collectorSelector>[0], "selected" | "expectedLearningRecords">;
function installedBody(input: InstalledWeb2ManagedServiceInputs, route?: CollectorRoute) {
  const body = structuredClone(input); exact(object(body), ["schema", "installationId", "serviceTrust", "registration", "publisherPolicy",
    ...(Object.hasOwn(body, "collector") ? ["collector"] : []),
    ...(Object.hasOwn(body, "managedProfileHash") ? ["managedProfileHash"] : []),
    ...(Object.hasOwn(body, "managedProfileGeneration") ? ["managedProfileGeneration"] : [])]);
  if (Object.hasOwn(body, "managedProfileHash"))
    insist(typeof body.managedProfileHash === "string" && /^0x[0-9a-f]{64}$/.test(body.managedProfileHash), "managed_installed_profile_hash_invalid", 409);
  if (Object.hasOwn(body, "managedProfileGeneration"))
    insist(body.managedProfileHash && Number.isSafeInteger(body.managedProfileGeneration) && body.managedProfileGeneration! > 0,
      "managed_installed_profile_generation_invalid", 409);
  exact(object(body.serviceTrust), ["keyId", "spki"]);
  insist(body.schema === "pirate.linux-web2-managed-service-inputs/1", "managed_installed_inputs_unavailable", 503);
  const r = authenticatedManagedRegistration(body.registration, body.serviceTrust), policy = parsePolicyDocument(body.publisherPolicy);
  insist(body.installationId === r.scope.hostInstallationId && policy.deployment.chainId === 6343 &&
    policy.deployment.directory === r.deployment.directoryProfile.directory && policy.deployment.directoryCodeHash === r.deployment.directoryProfile.directoryCodeHash &&
    policy.deployment.directoryAbiSha256 === r.deployment.directoryProfile.directoryAbiSha256 &&
    policy.deployment.sourceCommit === r.deployment.directoryProfile.sourceCommit &&
    String(policy.deployment.deploymentBlock) === r.deployment.directoryProfile.deploymentBlock,
    "managed_installed_binding_changed", 409);
  const { collector, registration, serviceTrust: trust } = body;
  if (Object.hasOwn(body, "collector")) insist(collector && body.managedProfileGeneration, "managed_installed_binding_changed", 409);
  if (route) {
    collectorSelector({ selected: route.selected, expectedLearningRecords: route.expectedLearningRecords,
      registration, trust, collector })(parsePlan(r.registrationOriginal.plan).config);
  } else if (collector) {
    const hasPractice = Object.hasOwn(collector, "practice");
    exact(object(collector), hasPractice ? ["original", "practice"] : ["original"]);
    const config = parsePlan(r.registrationOriginal.plan).config;
    collectorSelector({ selected: true, registration, trust, collector: { original: collector.original } })(config);
    // Generic grant readers have no independent practice target. Authenticate
    // the second signature and its entire scope without authorizing that route.
    if (hasPractice) {
      const record = collector.practice!;
      exact(object(record), ["schema", "keyId", "body", "signature"]);
      const practice = verifyRecord(record, trust), digest = managedDigest(practice.configurationSha256);
      insist(digest !== r.configurationSha256 && canonical(practice) === canonical({
        ...collector.original.body, configurationSha256: digest,
      }), "managed_installed_binding_changed", 409);
    }
  }
  return { body, r, policy };
}
/** Pure authentication helper for installed managed service inputs. Verifies
 * both the outer record against `trust` and the inner registration against
 * `body.serviceTrust`, and checks `expectedInstallationId`. */
export function authenticateInstalledWeb2ManagedServiceInputs(
  record: SignedRecord<InstalledWeb2ManagedServiceInputs>,
  trust: TrustAnchor,
  expectedInstallationId: string,
  route?: CollectorRoute,
) {
  const verified = installedBody(verifyRecord(structuredClone(record), structuredClone(trust)), route);
  insist(
    verified.body.installationId === expectedInstallationId,
    "managed_installed_binding_changed",
    409,
  );
  return verified;
}
/** Callable host provisioning producer. Input authority comes from the signed
 * Pirate registration and the independently installed host signing channel.
 * It adopts existing refs/generations and signs only this validated record. */
export async function provisionWeb2ManagedServiceInputs(input: {
  body: InstalledWeb2ManagedServiceInputs; trust: TrustAnchor;
  signing: Pick<KeyChannel, "withSecret">; keyReference: string; generation: number;
}) {
  const { body } = installedBody(input.body), trust = structuredClone(input.trust),
    ref = text(input.keyReference, 256), generation = input.generation;
  insist(ref.length > 0 && !/[\x00-\x1f\x7f\u2028\u2029]/.test(ref) && Number.isSafeInteger(generation) && generation > 0, "managed_provisioning_custody_unavailable", 503);
  return input.signing.withSecret(ref, generation, async bytes => signRecord(body, trust, bytes));
}
class ManagedTransportUnknown extends Error {
  constructor() { super("managed_service_transport_unknown"); }
}
interface ManagedTransport {
  key: Pick<KeyChannel, "withSecret">;
  transport?: (request: Request) => Promise<Response>;
}
type RenewalAction = "renewal" | "renewal-attachment";
function managedTransport(input: ManagedTransport, { body, r }: ReturnType<typeof installedBody>,
  check: () => Promise<void>, mode: "active" | "renewal") {
  const credential = structuredClone(r.credential);
  return async function call(action: "prepare" | "attach" | "reconcile" | RenewalAction | "renewal-attach", value: unknown) {
    await check();
    return input.key.withSecret(credential.keyReference, credential.generation, async bytes => {
      const secret = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      insist(/^[A-Za-z0-9_-]{32,512}(?![\s\S])/.test(secret) && hashText(secret) === credential.sha256,
        "managed_installation_credential_changed", 409);
      await check();
      const deadline = AbortSignal.timeout(15000), request = new Request(r.serviceOrigin + "/v1/managed-publishing/" + action, {
        method: "POST", redirect: "manual", signal: deadline,
        ...(mode === "renewal" ? { cache: "no-store" as const } : {}),
        headers: { "content-type": "application/json", authorization: "Bearer " + secret,
          "x-pirate-installation": body.installationId, "x-pirate-admission": r.admissionReference }, body: canonical(value),
      });
      let response: Response;
      let onAbort: (() => void) | undefined;
      try {
        // Abort bounds the real fetch. The race also bounds a selected transport
        // that does not implement AbortSignal; it cannot authorize a retry.
        response = await Promise.race([(input.transport ?? fetch)(request), new Promise<never>((_, reject) => {
          onAbort = () => reject(new ManagedTransportUnknown());
          if (deadline.aborted) onAbort(); else deadline.addEventListener("abort", onAbort, { once: true });
        })]);
      } catch { await check(); throw new ManagedTransportUnknown(); }
      finally { if (onAbort) deadline.removeEventListener("abort", onAbort); }
      await check();
      if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw new ManagedTransportUnknown(); }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status >= 500) throw new ManagedTransportUnknown();
        throw new CommunityError("managed_service_refused", response.status);
      }
      insist(response.headers.get("content-type") === "application/json", "managed_service_response_invalid", 503);
      if (mode === "renewal") insist(response.status === 200 && !response.redirected &&
        (!response.url || response.url === request.url) && response.headers.get("cache-control") === "no-store",
        "managed_service_response_invalid", 503);
      let result: unknown;
      try {
        const json = new TextDecoder("utf-8", { fatal: true }).decode(await readCanonicalBytes(response, 65536, deadline));
        result = JSON.parse(json);
        // The renewal handler emits Response.json. Reject ambiguous duplicate
        // fields, especially conflicting null and non-null admission values.
        if (mode === "renewal") insist(JSON.stringify(result) === json, "managed_service_response_invalid", 503);
      }
      catch { await check(); throw new ManagedTransportUnknown(); }
      await check(); deadline.throwIfAborted(); return result;
    });
  };
}
export async function createWeb2ManagedServiceInputs(input: {
  record: SignedRecord<InstalledWeb2ManagedServiceInputs>;
  trust: TrustAnchor;
  key: KeyChannel;
  lease: OperationLease;
  now(): number;
  currentInstalled(): Promise<SignedRecord<InstalledWeb2ManagedServiceInputs>>;
  transport?: (request: Request) => Promise<Response>;
}): Promise<{ managedGrant: ManagedOwnerGrantPort; publisher: PublisherProofSigner }> {
  const record = structuredClone(input.record), trust = structuredClone(input.trust),
    selected = installedBody(verifyRecord(record, trust)), { body, r, policy } = selected,
    selection = selectionFor(r), custody = structuredClone(r.custody);
  insist(input.lease.installationId === body.installationId, "managed_installed_binding_changed", 409);
  async function check() {
    await input.lease.assertHeld();
    const current = installedBody(verifyRecord(await input.currentInstalled(), trust));
    insist(canonical(current.body) === canonical(body) && input.lease.installationId === body.installationId &&
      Number.isSafeInteger(input.now()), "managed_installed_binding_changed", 409);
    await input.lease.assertHeld();
  }
  const publisher = createWeb2PublisherProofSigner({ key: input.key, keyReference: custody.keyReference, generation: custody.generation,
    installationId: body.installationId, publisher: address(custody.publisher), lease: input.lease, policy, now: input.now,
    currentBinding: async () => { await check(); return { keyReference: custody.keyReference, generation: custody.generation,
      installationId: custody.installationId, publisher: address(custody.publisher) }; },
  });
  const call = managedTransport(input, selected, check, "active");
  const unknown = (): GrantAttachmentObservation => ({ selectionDigest: selection.selectionDigest, grantDigest: r.grant.sha256,
    admissionReference: r.admissionReference, state: "unknown" });
  const observe = async (action: "attach" | "reconcile", digest: Parameters<ManagedOwnerGrantPort["attach"]>[0]) => {
    insist(digest === selection.selectionDigest, "managed_selection_changed", 409);
    try {
      const value = await call(action, { selectionDigest: digest });
      // Runtime validation belongs to the frozen attachment owner.
      return requireGrantObservation(JSON.parse(canonical(value)), selection);
    } catch (error) { if (error instanceof ManagedTransportUnknown) return unknown(); throw error; }
  };
  const managedGrant: ManagedOwnerGrantPort = {
    async prepare(scope) {
      insist(canonical(scope) === canonical(r.scope), "managed_scope_changed", 409);
      const result = await call("prepare", { scope });
      const checked = configuredGrantSelection(JSON.parse(canonical(result)), r.scope);
      insist(canonical(checked) === canonical(selection), "managed_selection_changed", 409);
      return checked;
    },
    attach: digest => observe("attach", digest), reconcile: digest => observe("reconcile", digest),
  };
  await check();
  // Verifies selected actual key without generating, rotating or exporting it.
  const actual = await publisher.selected();
  insist(actual.custodyBindingDigest === custody.custodyBindingDigest, "managed_custody_changed", 409);
  return { managedGrant, publisher };
}

type RenewalPair = {
  previous: SignedRecord<InstalledWeb2ManagedServiceInputs>;
  successor: SignedRecord<InstalledWeb2ManagedServiceInputs>;
};

type RenewalInput = RenewalPair & ManagedTransport & {
  trust: TrustAnchor;
  lease: Pick<OperationLease, "installationId" | "assertHeld">;
  now(): number;
  currentInstalled(): Promise<RenewalPair>;
};

function renewalClient(input: RenewalInput, action: RenewalAction) {
  const { lease, now, currentInstalled, key, transport } = input;
  const installationId = lease.installationId;
  const pair = structuredClone({ previous: input.previous, successor: input.successor });
  const authenticate = (record: RenewalPair["previous"]) => {
    exact(object(record), ["schema", "keyId", "body", "signature"]);
    return authenticateInstalledWeb2ManagedServiceInputs(record, input.trust, installationId);
  };
  const a = authenticate(pair.previous), b = authenticate(pair.successor);
  const previous = selectionFor(a.r), successor = selectionFor(b.r);
  insist(canonical(a.body.serviceTrust) === canonical(b.body.serviceTrust) &&
    canonical(a.body.publisherPolicy) === canonical(b.body.publisherPolicy) &&
    canonical(a.body.collector ?? null) === canonical(b.body.collector ?? null) &&
    a.r.serviceOrigin === b.r.serviceOrigin && canonical(a.r.scope) === canonical(b.r.scope) &&
    canonical(a.r.custody) === canonical(b.r.custody) && a.r.configurationSha256 === b.r.configurationSha256 &&
    canonical(a.r.registrationOriginal) === canonical(b.r.registrationOriginal) &&
    previous.admissionReference !== successor.admissionReference && previous.grant.sha256 !== successor.grant.sha256,
    "managed_original_conflict", 409);
  insist(
    isValidGrantWindowOrder(previous.grant, successor.grant, {
      previousAdmissionReference: previous.admissionReference,
      successorAdmissionReference: successor.admissionReference,
    }),
    "owner_budget_window_overlap",
    409,
  );

  // Compare both complete signed records with the authenticated snapshots,
  // including on entry to the secret callback and after reading the response.
  const pinned = canonical(pair);
  async function check() {
    await lease.assertHeld();
    const current = await currentInstalled();
    insist(canonical(current) === pinned && lease.installationId === installationId,
      "managed_installed_binding_changed", 409);
    await lease.assertHeld();
    const seconds = now();
    insist(Number.isSafeInteger(seconds), "owner_grant_outside_window", 403);
    requireOwnerGrantTime(successor.grant, seconds);
    if (previous.grant.expiresAt > successor.grant.validFrom) {
      await verifyOwnerEarlySupersessionPermit(previous.grant, successor.grant, {
        previousAdmissionReference: previous.admissionReference,
        successorAdmissionReference: successor.admissionReference,
        now: seconds,
      });
    }
  }
  const call = managedTransport({ key, transport }, b, check, "renewal");
  const request = {
    scope: b.r.scope,
    previousSelectionDigest: previous.selectionDigest,
    selectionDigest: successor.selectionDigest,
    previousRegistrationDigest: hashJson(a.body.registration),
    registrationDigest: hashJson(b.body.registration),
  };
  async function read() {
    const value = object(await call(action, request));
    exact(value, ["journal", "previousAdmission", "currentSelectionDigest", "successorAdmission"]);
    const identity = object(value.journal);
    exact(identity, ["epoch", "restoreAnchorSha256"]);
    const journal = { epoch: managedDigest(identity.epoch), restoreAnchorSha256: managedDigest(identity.restoreAnchorSha256) };
    const previousAdmission = requireGrantObservation(value.previousAdmission as GrantAttachmentObservation, previous);
    const successorAdmission = value.successorAdmission === null ? null :
      requireGrantObservation(value.successorAdmission as GrantAttachmentObservation, successor);
    insist(previousAdmission.state === "attached" && value.currentSelectionDigest === successor.selectionDigest,
      "managed_renewal_unavailable", 409);
    return { journal, previousAdmission, currentSelectionDigest: successor.selectionDigest, successorAdmission };
  }

  return { read, call, request, successor, scope: b.r.scope };
}

/** Managed half of a server-only inspection. The caller owns the settled host
 * proof, durable intent and review binding. Never replace the active adapter. */
export async function inspectWeb2ManagedRenewal(input: RenewalInput) {
  const { read: observe, call, successor, scope: expected } = renewalClient(input, "renewal");
  async function read() {
    const proof = await observe();
    insist(proof.successorAdmission === null || proof.successorAdmission.state === "absent",
      "managed_renewal_unavailable", 409);
    return proof;
  }
  const proof = await read(), journal = canonical(proof.journal);
  let available = proof.successorAdmission === null;
  // Historical prepare can replay after revocation. Fence one attempt with
  // current reads of the same journal. A lost reply requires a new inspection.
  const prepare: ManagedOwnerGrantPort["prepare"] = async scope => {
    insist(canonical(scope) === canonical(expected), "managed_scope_changed", 409);
    insist(available, "managed_renewal_unavailable", 409);
    available = false;
    const before = await read();
    insist(canonical(before.journal) === journal && before.successorAdmission === null, "managed_original_conflict", 409);
    const result = await call("prepare", { scope: expected });
    insist(canonical(result) === canonical(successor), "managed_selection_changed", 409);
    const after = await read();
    insist(canonical(after.journal) === journal && after.successorAdmission !== null, "managed_original_conflict", 409);
    return structuredClone(successor);
  };
  return { ...proof, prepare };
}

/** The host owns consent and durable intent. After a lost reply, inspect again
 * for evidence only. Neither a historical acknowledgement nor an uncertain
 * observation permits another dispatch. */
export async function inspectWeb2ManagedRenewalAttachment(input: RenewalInput) {
  const { read: observe, call, request, successor } = renewalClient(input, "renewal-attachment");
  async function read() {
    const proof = await observe(), admission = proof.successorAdmission;
    insist(admission && (admission.state === "absent" || admission.state === "attached"),
      "managed_renewal_unavailable", 409);
    return { ...proof, successorAdmission: admission };
  }
  const proof = await read(), journal = canonical(proof.journal);
  let available = proof.successorAdmission.state === "absent";
  const attach: ManagedOwnerGrantPort["attach"] = async selectionDigest => {
    insist(selectionDigest === successor.selectionDigest, "managed_selection_changed", 409);
    insist(available, "managed_renewal_unavailable", 409);
    available = false;
    const before = await read();
    insist(canonical(before.journal) === journal && before.successorAdmission.state === "absent",
      "managed_original_conflict", 409);
    const reply = requireGrantObservation(await call("renewal-attach", { ...request, journal: before.journal }) as GrantAttachmentObservation, successor);
    insist(reply.state === "attached", "managed_attachment_unknown", 503);
    const after = await read();
    insist(canonical(after.journal) === journal && after.successorAdmission.state === "attached",
      "managed_original_conflict", 409);
    return after.successorAdmission;
  };
  return { ...proof, attach };
}
