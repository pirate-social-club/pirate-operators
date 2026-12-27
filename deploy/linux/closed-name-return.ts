import assert from "node:assert/strict";
import { isIP } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { D1Database } from "@cloudflare/workers-types";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2NativeOriginal } from "../../packages/community/web2-native-business-binding.ts";
import { hostedEnrollmentStatusFrom } from "../../packages/community-setup/linux-web2-profile.ts";
import { hash, privateDirectory, rawDigest } from "./backend-state.ts";
import { primaryFolder } from "./community-copy-files.ts";
import { returnedDatabase, type ReturnedSite } from "./community-return-finish.ts";
import { readReturnedPlan } from "./community-return-plan.ts";
import { sqliteD1 } from "./d1-sqlite.ts";
import { readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import { RETURN_GUARD } from "./maintenance-guard.ts";
import { primaryAdmission, primaryPlacement } from "./primary-admission.ts";
import type { PublicIngress } from "./public-ingress.ts";
import { policyPrimary, verifiedPrimaryIdentity } from "./shared-ingress.ts";
import { requireHostIdentities, type HostIdentities } from "./web2-host-keys.ts";
import { assertNoDirectLiveGraphBindings, requirePrivateWriter, selectsPaidLive } from "./web2-live-release.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

const backend = "state/service/service-secrets/backend.json";
const limit = 16 * 1024 ** 2;
const other = "community_return_other_community";

async function placedCopy(state: string, identities: HostIdentities) {
  const returned = join(state, "returned"), maintenance = join(state, "maintenance");
  await privateDirectory(returned);
  const receipt = await readPrivateJSON<{
    copySha256: string; placed: number; identitiesSha256: string; kept: string[];
  }>(join(returned, "placed.json"), limit);
  const { copySha256, placed, kept, identitiesSha256 } = receipt;
  assert(typeof copySha256 === "string" && rawDigest(copySha256) && Number.isSafeInteger(placed) && placed > 0 &&
    Array.isArray(kept) && kept.includes(backend) && identitiesSha256 === hash(JSON.stringify(identities) + "\n"),
    "community_return_not_placed");
  const checkGuard = async () => {
    await privateDirectory(maintenance);
    const guard = await readPrivateJSON(join(maintenance, "maintenance-guard.json"), 65536);
    assert(isDeepStrictEqual(guard, { schema: RETURN_GUARD, copySha256 }), "community_return_guard_changed");
  };
  await checkGuard();
  return checkGuard;
}

// The host installation label and the registrar's installation ID are distinct.
// The restored Wizard must still name the enrollment in the signed native plan.
async function priorEnrollment(state: string, trust: TrustAnchor, policy: Web2RuntimeBindingPolicy,
  identities: HostIdentities, controller: string) {
  const file = await returnedDatabase(join(state, "data/db"));
  const db = sqliteD1(new DatabaseSync(file, { readOnly: true }));
  let saved;
  try { saved = await readReturnedPlan(db as unknown as D1Database); } finally { db.close(); }
  const original = await web2NativeOriginal(saved.original);
  const { draft, installationId, hostFingerprint, enrollment: evidence } = original.record.body;
  assert(isDeepStrictEqual(original.trust, trust) && nativeDigest(original) === saved.digest &&
    installationId === policy.installationId && hostFingerprint === policy.hostFingerprint &&
    original.durableScope === identities.durableScope && draft.origin === policy.origin &&
    draft.configuration.publisher === identities.addresses.publisher && draft.configuration.communityKey === identities.communityKey &&
    draft.configuration.controller === controller && draft.enrollment.communityId === identities.communityId, other);
  const wizard = await readPrivateJSON<{ schema: string; revision: number; enrollment: unknown }>(
    join(state, "wizard/web2-wizard-original.json"), limit);
  const enrollment = hostedEnrollmentStatusFrom(wizard.enrollment);
  const registration = enrollment.operations.find(op => op.kind === "registration");
  assert(wizard.schema === "pirate.web2-wizard-original/1" && Number.isSafeInteger(wizard.revision) && wizard.revision > 0 &&
    enrollment.enrollmentId === draft.enrollment.enrollmentId && enrollment.installationId === draft.enrollment.installationId &&
    enrollment.communityId === identities.communityId && enrollment.configurationUri === draft.enrollment.configurationUri &&
    isDeepStrictEqual(enrollment.profile, draft.enrollment.profile) &&
    registration?.state === "consumed" && registration.transactionHash &&
    (evidence.schema !== "pirate.linux-web2-enrollment-evidence/1" || registration.transactionHash === evidence.transactionHash), other);
  return enrollment;
}

/** Only for unsigned preparation. Recheck the same guard after composing the remaining inputs. */
export async function assertClosedNameReturn(input: {
  state: string; keys: string; installationId: string; trust: TrustAnchor; identities: HostIdentities;
  ingress: PublicIngress; controller: string; drawingWallet?: string;
  liveSelected: boolean; approval: "prior" | "current";
}) {
  const { state, keys, installationId, trust, identities, ingress } = input;
  const checkGuard = await placedCopy(state, identities);
  requireHostIdentities(identities, ingress.upstreamServerName);
  const archive = await readPrivateJSON<{ bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy> }>(
    join(state, "returned", backend), limit);
  const policy = verifyRecord(archive.bindingPolicy, trust);
  assert(policy.schema === "pirate.web2-runtime-binding-policy/1" && policy.installationId === installationId &&
    policy.graph.installationId === installationId && policy.graph.durableScope === identities.durableScope &&
    policy.preassignedCommunityKey === identities.communityKey && policy.publisherCustody?.publisher === identities.addresses.publisher &&
    policy.origin === ingress.origin && policy.ingress.upstreamCaSha256 === identities.upstreamCaSha256, other);

  const leaf = policyPrimary(policy), tls = ingress.tls;
  assert(leaf && policy.ingress.tls.kind === "hns-primary" && tls.kind === "hns-primary" && tls.placement &&
    primaryFolder(leaf) === primaryFolder(tls.entrance, keys) &&
    isDeepStrictEqual(await verifiedPrimaryIdentity(tls.entrance),
      { tlsCertSha256: leaf.tlsCertSha256, allowedSpkiSha256: leaf.allowedSpkiSha256 }), "community_return_primary_changed");
  const prior = primaryPlacement(policy.ingress.tls.placement);
  assert(prior.hostFingerprint === policy.hostFingerprint && prior.hostFingerprint !== tls.placement.hostFingerprint &&
    prior.ipv4 !== tls.placement.ipv4 && prior.ipv6 === tls.placement.ipv6, "community_return_other_machine");
  if (input.liveSelected === true) {
    assert(selectsPaidLive(policy.live) &&
      requirePrivateWriter(policy.live.privateWriter, prior.ipv4).feedOwner === identities.addresses["live-feed"],
      "hns_primary_live_refused");
  } else {
    assert(input.liveSelected === false && !Object.hasOwn(policy, "live") && !Object.hasOwn(policy, "liveClient") &&
      !Object.hasOwn(policy.target, "livePolicyDigest") && !Object.hasOwn(policy.graph, "privatePlayback"),
      "hns_primary_live_refused");
    assertNoDirectLiveGraphBindings(policy.graph);
  }

  const site = await readPrivateJSON<ReturnedSite>(join(state, "returned/site.json"), 65536);
  const accounts = { ...identities.addresses, ...(input.drawingWallet && { drawing: input.drawingWallet }) };
  assert(site.schema === "pirate.community-return-site/1" && site.hostname === identities.hostname &&
    Number.isSafeInteger(site.readAt) && site.readAt > 0 && Array.isArray(site.own) && Array.isArray(site.old) &&
    site.own.includes(tls.placement.ipv4) && site.old.includes(prior.ipv4) &&
    site.own.every(ip => isIP(ip)) && site.old.every(ip => isIP(ip) && !site.own.includes(ip)) &&
    site.accounts.operator && site.accounts.publisher && site.accounts["live-feed"] &&
    Object.keys(site.accounts).length === Object.keys(accounts).length && Object.entries(accounts).every(([role, address]) => {
      const count = site.accounts[role];
      return count?.address === address && Number.isSafeInteger(count.transactions) && count.transactions >= 0;
    }), "community_return_site_invalid");

  const ids = await priorEnrollment(state, trust, policy, identities, input.controller);
  // A mismatch on the new host returns before checking the commit digest.
  // Verify the committed decision against the restored enrollment, including
  // on a retry after the registrar has approved the new placement.
  const placement = input.approval === "prior" ? prior : tls.placement;
  const refusal = await primaryAdmission({ ...ingress, tls: { ...tls, placement } }, ids, true);
  if (refusal) throw Error(refusal);
  return checkGuard;
}
