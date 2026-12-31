import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { canonical, exact, hashJson, object } from "../../packages/community/common.ts";
import { nativeDigest } from "../../packages/community/native-business-binding.ts";
import { web2ApplicationReleaseBody, web2NativeOriginal, web2NativeUpgrade } from "../../packages/community/web2-native-business-binding.ts";
import { web2PrivatePracticeActivationBody, type Web2PrivatePracticeActivation } from "../../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { verifyRecord, type SignedRecord } from "./installed-records.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import { buildWeb2PrivatePracticeFromPolicy } from "./web2-private-practice-release.ts";
import { verifyWeb2HostAdmission, type Web2HostAdmission } from "./web2-profile-authority.ts";
import { requireWeb2CollectorGraph, type Web2CollectorGraph, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

// Internal launcher inputs only. The installed launch and its trust anchor,
// verified full release, original identity and authenticated managed pins must
// come from the host independently of the child. Never decode this from HTTP.
interface CollectorHost {
  mode: "serve" | "initialize" | "cold-reconcile";
  bootId: string;
  now: number;
  launch: Web2LaunchConfiguration;
  originalDigest: string;
  policy: SignedRecord<Web2RuntimeBindingPolicy>;
  admission: SignedRecord<Web2HostAdmission>;
  practice?: SignedRecord<Web2PrivatePracticeActivation>;
  pins?: {
    activationDigest: string;
    managedProfileHash: string;
    managedProfileGeneration: number;
    custodyBindingDigest: string;
  };
}

// Absent before readiness. Use the actual child values and the launcher's
// digest of the practice activation used to build that child's graph. A later
// read of a mutable activation file cannot establish what workerd embedded.
interface LoadedCollectorBoot {
  bootId: string;
  original: string;
  upgrade: string | null;
  activation: string | null;
  recognition: string;
  practiceActivationDigest: string | null;
  practiceProfile: string | null;
  danceExpiry: string | null;
}

/** Offline canonical comparison value only. No environment binding or grant.
 * Applied receipts, holds, active storage and fresh safe state remain separate. */
export async function web2CollectorBoot(host: CollectorHost, loaded?: LoadedCollectorBoot): Promise<string | undefined> {
  if (host.mode !== "serve" || !loaded || !loaded.activation || !host.pins) return;
  const { launch, bootId, now, pins, originalDigest, policy: signedPolicy, admission, practice } = structuredClone(host);
  assert(launch.schema === "pirate.linux-web2-launch/1" && pins, "collector_launch_required");
  exact(object(pins), ["activationDigest", "managedProfileHash", "managedProfileGeneration", "custodyBindingDigest"]);
  const { trust } = launch;
  const release = verifyRecord(launch.release, trust);
  const graph: Web2CollectorGraph = release.graph;
  if (!Object.hasOwn(graph, "recognitionCollector")) return;
  const policy = verifyRecord(signedPolicy, trust);
  const child = structuredClone(loaded);
  exact(object(child), ["bootId", "original", "upgrade", "activation", "recognition",
    "practiceActivationDigest", "practiceProfile", "danceExpiry"]);
  assert(typeof bootId === "string" && /^[0-9a-f]{64}$/.test(bootId) && child.bootId === bootId &&
    typeof child.original === "string" && (child.upgrade === null || typeof child.upgrade === "string") &&
    typeof child.activation === "string" && child.activation.length <= 2 ** 20, "collector_boot_changed");

  const upgraded = child.upgrade === null ? undefined : await web2NativeUpgrade(child.upgrade, child.original);
  const original = upgraded?.original ?? await web2NativeOriginal(child.original);
  const first = original.record.body, active = upgraded?.upgrade ?? original;
  const plan = active.record.body, { generation, installationId, targetDigest } = plan;
  requireWeb2CollectorGraph(policy, graph, plan, release);
  const choice = graph.recognitionCollector;
  assert(choice && typeof installationId === "string" && installationId.length > 0 &&
    first.generation === 1 && nativeDigest(original) === originalDigest &&
    nativeDigest(original.trust) === nativeDigest(trust) && launch.upgradeDigest === upgraded?.upgradeDigest &&
    launch.minimumGeneration === generation && policy.origin === plan.draft.origin &&
    launch.currentAdmissionFile === policy.currentAdmissionFile && graph.installationId === installationId &&
    release.root === policy.graph.releaseRoot && graph.releaseRoot === release.root &&
    nativeDigest(active.release) === nativeDigest(launch.applicationRelease) &&
    nativeDigest(active.release.body) === nativeDigest(web2ApplicationReleaseBody(release)), "collector_release_changed");

  const current = verifyWeb2HostAdmission({ trust, now: () => now, installationId, draft: plan.draft,
    releaseArtifactDigest: release.artifactDigest, targetDigest, hostFingerprint: plan.hostFingerprint,
    minimumGeneration: generation, planId: plan.planId }, admission);
  assert(current.generation === generation && Number.isSafeInteger(policy.issuedAt) &&
    policy.issuedAt <= current.issuedAt && policy.expiresAt === current.expiresAt, "collector_admission_changed");

  const firstConfig = first.draft.configuration;
  const bindings = (name: string) => graph.applicationBindings.filter(b => b.name === name);
  const publishing = "WEB2_PUBLISHING_ACTIVATION_JSON", recognition = "RECOGNITION_PROFILE_JSON";
  const profile = "COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON", expiry = "WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT";
  assert(!graph.secretBindings.some(b => [publishing, recognition, profile, expiry].includes(b.name)) &&
    !bindings(profile).length && !bindings(expiry).length && firstConfig.configurationRevision === 1 &&
    firstConfig.learningRecords === "0x0000000000000000000000000000000000000000" &&
    typeof child.recognition === "string" && canonical(JSON.parse(child.recognition)) === canonical(firstConfig.policies.recognition),
    "collector_profile_changed");
  assert.deepEqual(bindings(recognition), [{ name: recognition, text: child.recognition }], "collector_profile_changed");
  assert.deepEqual(bindings(publishing), [{ name: publishing,
    file: join(dirname(policy.currentAdmissionFile), "web2-publishing-activation.json") }], "collector_activation_changed");

  // Both activations remain bound to generation one across an upgrade.
  const signed = object(JSON.parse(child.activation));
  exact(signed, ["schema", "keyId", "body", "signature"]);
  const activation = web2PublishingActivationBody(verifyRecord(signed as unknown as SignedRecord<unknown>, trust), first);
  const activationDigest = nativeDigest(activation);
  const { managedProfileHash, managedProfileGeneration, attachment } = activation;
  assert(activationDigest === pins.activationDigest && managedProfileHash && managedProfileGeneration &&
    managedProfileHash === pins.managedProfileHash && managedProfileGeneration === pins.managedProfileGeneration &&
    attachment.custodyBindingDigest === pins.custodyBindingDigest, "collector_activation_changed");
  assert(first.publishingAttachmentDigest === undefined || first.publishingAttachmentDigest === attachment.digest,
    "collector_attachment_changed");
  const { validFrom, expiresAt: grantExpiry } = attachment.selection.grant;
  let expiresAt = Math.min(current.expiresAt, grantExpiry * 1000);
  let selected = null;
  const learningRecords = choice.expectedLearningRecords;
  if (learningRecords) {
    if (!practice || !child.practiceProfile || !child.practiceActivationDigest) return;
    const applied = web2PrivatePracticeActivationBody(verifyRecord(practice, trust), first, policy.privatePracticeTemplate);
    const produced = buildWeb2PrivatePracticeFromPolicy(first.draft.deployment, original.durableScope, applied.privatePractice);
    const until = applied.danceOwnerContextExpiresAtSeconds;
    assert(nativeDigest(applied) === child.practiceActivationDigest && applied.learningRecords === learningRecords &&
      applied.privatePracticeDigest === choice.privatePracticeDigest && applied.configurationRevision === 2 &&
      applied.configurationSha256 === hashJson({ ...firstConfig, configurationRevision: 2, learningRecords }) &&
      child.practiceProfile === produced.applicationBindings.find(b => b.name === profile)?.text &&
      child.danceExpiry === (until === undefined ? null : String(until)), "collector_practice_changed");
    if (until !== undefined) expiresAt = Math.min(expiresAt, until * 1000);
    selected = { activationDigest: child.practiceActivationDigest, learningRecords,
      privatePracticeDigest: applied.privatePracticeDigest, configurationSha256: applied.configurationSha256,
      profileHash: hashJson(produced.profile) };
  } else {
    assert(practice === undefined && child.practiceProfile === null && child.practiceActivationDigest === null &&
      child.danceExpiry === null, "collector_practice_changed");
  }
  assert(validFrom * 1000 <= now && now < expiresAt, "collector_boot_expired");
  const value = canonical({ schema: "pirate.linux-collector-serve/1", bootId, installationId, generation, targetDigest,
    originalDigest, planDigest: nativeDigest(plan), upgradeDigest: upgraded?.upgradeDigest ?? null,
    applicationReleaseDigest: nativeDigest(active.release), launchDigest: nativeDigest(launch), activationDigest,
    managedProfileHash, managedProfileGeneration, practice: selected, expiresAt });
  assert(Buffer.byteLength(value) <= 2048, "collector_boot_too_large");
  return value;
}
