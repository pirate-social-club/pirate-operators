import type { Address } from "viem";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "../../deploy/linux/record-verification.ts";
import { exact, hashJson, insist, object } from "../community/common.ts";
import type { CommunityConfig } from "../community/config-manifest.ts";
import { parsePlan } from "../community/hosted-enrollment.ts";
import { address } from "../community/manifest-core.ts";
import { authenticatedManagedRegistration, type ManagedPublishingRegistration } from "../release/managed-publishing-admission.ts";
import { checkCollector, type CollectorSelection } from "./collector-channel.ts";

export interface CollectorRevisions {
  original: SignedRecord<CollectorSelection>;
  practice?: SignedRecord<CollectorSelection>;
}

/** Selection and the practice target come from independent, reviewed inputs.
 * Call the returned lookup with a fresh verified configuration on each change. */
export function collectorSelector(input: {
  selected: boolean;
  collector?: CollectorRevisions;
  registration: SignedRecord<ManagedPublishingRegistration>;
  trust: TrustAnchor;
  expectedLearningRecords?: Address;
}): (current: CommunityConfig) => SignedRecord<CollectorSelection> | undefined {
  const { selected, collector, registration, trust, expectedLearningRecords } = input;
  if (selected === false) {
    insist(collector === undefined, "collector_selection_unexpected", 409);
    return () => undefined;
  }
  insist(selected === true && collector, "collector_selection_required", 409);
  exact(object(collector), expectedLearningRecords === undefined ? ["original"] : ["original", "practice"]);

  const { registrationOriginal, configurationSha256, scope } = authenticatedManagedRegistration(registration, trust);
  const { config } = parsePlan(registrationOriginal.plan);
  insist(hashJson(config) === configurationSha256 && config.communityId === scope.communityId &&
    config.installationId === scope.installationId && config.publisher === scope.publisher &&
    config.app.origin === scope.origin, "collector_installation_changed", 409);

  function verified(record: SignedRecord<CollectorSelection>, revision: CommunityConfig) {
    exact(object(record), ["schema", "keyId", "body", "signature"]);
    const body = verifyRecord(record, trust);
    exact(object(body), ["schema", "communityId", "installationId", "configurationSha256",
      "publisher", "siteOrigin", "serviceOrigin", "signer"]);
    checkCollector(body, revision);
    return structuredClone(record);
  }

  const slots = [verified(collector.original, config)];
  if (expectedLearningRecords !== undefined) {
    insist(collector.practice, "collector_selection_required", 409);
    slots.push(verified(collector.practice, {
      ...config, configurationRevision: 2, learningRecords: address(expectedLearningRecords),
    }));
  }

  return function collectorFor(current) {
    const digest = hashJson(current);
    const matches = slots.filter(record => record.body.configurationSha256 === digest);
    insist(matches.length === 1, "collector_selection_stale", 409);
    const match = matches[0]!;
    checkCollector(match.body, current);
    return structuredClone(match);
  };
}
