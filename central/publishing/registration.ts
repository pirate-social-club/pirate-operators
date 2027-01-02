import type { Hex } from "viem";
import { canonical, hashJson, insist, object } from "../../packages/community/common.ts";
import { assertDeployment, parseEnrollment, parsePolicyDocument, planDocument, policyHash }
  from "../../packages/community/hosted-enrollment.ts";
import { verifyRecord, type TrustAnchor } from "../record-signing.ts";
import type { ManagedPublishingRegistration } from "../../packages/release/managed-publishing-admission.ts";
import { selectedNetwork } from "../network.ts";

export interface RegistrationSource {
  communities: D1Database;
  registrar: D1Database;
  primaryTrust: TrustAnchor;
}

interface Settlement {
  body: string;
  policy: string;
  request_hash: string;
  raw: string;
  tx_hash: string;
  receipt: string;
}

// Only the registrar writes these records. A setup challenge may have expired
// long ago. Require the durable claim and safe settlement of this exact plan.
export async function registered(source: RegistrationSource, communityId: Hex, stage = "testnet") {
  const network = selectedNetwork(stage);
  const site = await source.communities.withSession("first-primary").prepare(
    "SELECT enrollment_id,installation_id,registration_tx,settings FROM communities WHERE community_id=?",
  ).bind(communityId).first<{ enrollment_id: Hex; installation_id: Hex; registration_tx: Hex; settings: string }>();
  insist(site, "central_registration_pending", 409);
  const journal = source.registrar.withSession("first-primary");
  const rows = await journal.prepare(`SELECT p.body,p.policy,p.request_hash,o.raw,o.tx_hash,o.receipt
    FROM hosted_enrollments e JOIN hosted_preparations p ON p.id=e.id
    JOIN hosted_operations o ON o.enrollment_id=e.id AND o.kind='registration'
    WHERE e.id=? AND e.community_id=? AND e.installation_id=? AND o.state='consumed'
      AND o.chain_id=? AND o.raw IS NOT NULL AND o.receipt IS NOT NULL LIMIT 2`)
    .bind(site.enrollment_id, communityId, site.installation_id, network.chainId).all<Settlement>();
  insist(rows.success && rows.results.length === 1, "central_registration_pending", 409);
  const row = rows.results[0]!;
  const e = parseEnrollment(JSON.parse(row.body)), policy = parsePolicyDocument(JSON.parse(row.policy));
  assertDeployment(policy, e.plan);
  const { config, uri, profile } = e.plan;
  const { installationId, directory, chainId } = profile;
  const origin = config.app.origin, enrollmentId = e.id;
  const settings = { network: network.stage, chainId, directory, communityId, installationId, origin,
    configurationUri: uri, publisher: config.publisher };
  insist(chainId === network.chainId && profile.communityId === communityId && installationId === site.installation_id &&
    enrollmentId === site.enrollment_id && policyHash(policy) === e.policyHash && site.settings === canonical(settings) &&
    row.tx_hash === site.registration_tx && object(JSON.parse(row.receipt)).transactionHash === row.tx_hash,
    "central_registration_conflict", 409);

  // The preparation commits to primary mode independently of the current route
  // list. A missing approval cannot turn a Handshake primary into a Web2 site.
  const prepared = { plan: e.plan.commitment, policy: e.policyHash, notice: e.noticeSha256 };
  if (row.request_hash !== hashJson(prepared)) {
    insist(row.request_hash === hashJson({ ...prepared, hostnameMode: "hns-primary" }), "central_registration_conflict", 409);
    const saved = await journal.prepare(`SELECT sequence,record FROM hosted_primary
      WHERE enrollment_id=? AND installation_id=? AND sequence>0 ORDER BY sequence DESC LIMIT 1`)
      .bind(enrollmentId, installationId).first<{ sequence: number; record: string }>();
    insist(saved, "central_primary_pending", 409);
    const approval = object(verifyRecord(JSON.parse(saved.record), source.primaryTrust));
    insist(approval.schema === "pirate.hns-primary-approval/1" && approval.sequence === saved.sequence &&
      approval.origin === origin && approval.communityId === communityId && approval.enrollmentId === enrollmentId &&
      approval.installationId === installationId, "central_primary_conflict", 409);
  }

  return { enrollmentId, installationId, match(r: ManagedPublishingRegistration) {
    const { scope, registrationOriginal } = r;
    insist(scope.communityId === communityId && scope.enrollmentId === enrollmentId && scope.installationId === installationId &&
      scope.origin === origin && scope.controller === config.controller && scope.publisher === config.publisher &&
      scope.postsContract === config.postsContract && canonical(scope.policy) === canonical(config.policies.admission) &&
      hashJson(config) === r.configurationSha256 && canonical(planDocument(e.plan)) === canonical(registrationOriginal.plan) &&
      registrationOriginal.transactionHash === row.tx_hash && registrationOriginal.rawTransaction === row.raw,
      "central_registration_conflict", 409);
  } };
}
