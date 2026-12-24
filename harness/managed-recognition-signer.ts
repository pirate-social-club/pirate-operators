// Rehearsal-only draft. Signs one reviewed recognition configuration for one
// community. It adds no cryptography: signRecord signs, and the two stock
// readers authenticate the registration and the finished record.
import { canonicalDigest, canonicalPublicKeyIdentity, signRecord, type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import { canonical, CommunityError, exact, hashJson, insist, integer, object } from "../packages/community/common.ts";
import { parsePlan } from "../packages/community/hosted-enrollment.ts";
import { RECOGNITION_QUOTA_MAXIMUM } from "../packages/recognition/effect-budget.ts";
import { recognitionProfile } from "../packages/recognition/intent.ts";
import { authenticatedManagedRegistration, managedDigest, type ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { trustedRecognitionConfiguration, type SharedRecognitionConfiguration } from "../services/shared-recognition-configuration.ts";

export type SignedConfiguration = SignedRecord<SharedRecognitionConfiguration>;

/** Supplied by the issuer. It lends the private key to one call and clears it. */
export type WithIssuerKey = (use: (pkcs8: Uint8Array) => Promise<SignedConfiguration>) => Promise<SignedConfiguration>;

/** Reviewed values typed by the operator, never read from the files they check. */
export interface Pins {
  trustDigest: string;
  registrationDigest: string;
  bodyDigest: string;
  bindingDigest: string;
  communityId: string;
  projectId: string;
  bucketId: string;
}

const catalogOrigins = ["https://api-v2.acrcloud.com", "https://us-api-v2.acrcloud.com"];
const maxRecordLength = 1024 * 1024; // Worker limit for RECOGNITION_CONFIGURATION_JSON.

/** Replace every failure with one fixed code. The original error may quote input. */
export async function step<T>(code: string, run: () => T | Promise<T>): Promise<T> {
  try { return await run(); }
  catch { throw new CommunityError(code, 409); }
}

export async function signRecognitionConfiguration(
  input: { trust: unknown; registration: unknown; body: unknown },
  pins: Pins,
  withIssuerKey: WithIssuerKey,
) {
  // Own the checked values, so nothing can change them while the key is opened.
  const selected = structuredClone(input), pin = structuredClone(pins);

  const { trust, issuerDigest } = await step("recognition_sign_trust_refused", () => {
    exact(object(selected.trust), ["keyId", "spki"]);
    insist(hashJson(selected.trust) === pin.trustDigest, "changed");
    const anchor = selected.trust as TrustAnchor;
    return { trust: anchor, issuerDigest: canonicalPublicKeyIdentity(anchor) };
  });

  const { signed, registration, config } = await step("recognition_sign_registration_refused", () => {
    const record = selected.registration as SignedRecord<ManagedPublishingRegistration>;
    const verified = authenticatedManagedRegistration(record, trust);
    const planned = parsePlan(verified.registrationOriginal.plan).config;
    insist(hashJson(record) === pin.registrationDigest && verified.scope.communityId === pin.communityId &&
      planned.communityId === pin.communityId && hashJson(planned) === verified.configurationSha256, "changed");
    return { signed: record, registration: verified, config: planned };
  });

  const { body, profile } = await step("recognition_sign_body_refused", () => {
    const value = selected.body as SharedRecognitionConfiguration;
    insist(canonicalDigest(value) === pin.bodyDigest, "changed");
    exact(object(value), ["schema", "profile", "binding", "journal", "quotas", "communities", ...(Object.hasOwn(value, "dailySongs") ? ["dailySongs"] : [])]);
    exact(object(value.journal), ["epoch", "restoreAnchorSha256"]);
    exact(object(value.quotas), ["service", "community"]);
    managedDigest(value.journal.epoch);
    managedDigest(value.journal.restoreAnchorSha256);
    integer(value.quotas.service, 1, RECOGNITION_QUOTA_MAXIMUM);
    integer(value.quotas.community, 1, value.quotas.service);
    if (Object.hasOwn(value, "dailySongs")) integer(value.dailySongs, 1, 1_000_000);
    const pinned = recognitionProfile(value.profile);
    insist(value.schema === "pirate.shared-recognition-service/1" &&
      canonical(pinned) === canonical(value.profile) &&
      canonical(config.policies.recognition) === canonical(pinned) &&
      Array.isArray(value.communities) && value.communities.length === 1 &&
      canonical(value.communities[0]) === canonical(signed), "changed");
    return { body: value, profile: pinned };
  });

  await step("recognition_sign_binding_refused", () => {
    const binding = object(body.binding);
    exact(binding, ["schema", "namespace", "catalogOrigin", "bucketId", "projectId", "identifyHost",
      "accessKeySha256", "associationEvidenceSha256"]);
    managedDigest(binding.accessKeySha256);
    managedDigest(binding.associationEvidenceSha256);
    insist(binding.schema === "pirate.managed-recognition-binding/1" &&
      hashJson(binding) === pin.bindingDigest && profile.providerBindingSha256 === pin.bindingDigest &&
      binding.namespace === profile.namespace && catalogOrigins.includes(String(binding.catalogOrigin)) &&
      binding.projectId === pin.projectId && binding.bucketId === pin.bucketId &&
      [pin.projectId, pin.bucketId].every((id) => /^[1-9][0-9]*(?![\s\S])/.test(id)) &&
      typeof binding.identifyHost === "string" && binding.identifyHost.length > 0 &&
      binding.identifyHost.length <= 256 && binding.identifyHost.trim() === binding.identifyHost, "changed");
  });

  // signRecord verifies its result against trust, so any other key is refused.
  const record = await step("recognition_sign_key_refused", () =>
    withIssuerKey(async (pkcs8) => signRecord(body, trust, pkcs8)));

  // The callback is outside this file. Trust only what the stock reader accepts.
  await step("recognition_sign_result_refused", () => {
    insist(canonical(trustedRecognitionConfiguration(record, trust)) === canonical(body) &&
      canonical(record).length <= maxRecordLength, "changed");
  });

  return {
    record,
    summary: {
      communityId: registration.scope.communityId,
      issuerDigest,
      registrationDigest: pin.registrationDigest,
      bindingDigest: pin.bindingDigest,
      bodyDigest: pin.bodyDigest,
      recordDigest: hashJson(record),
    },
  };
}
