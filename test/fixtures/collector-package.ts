// The inputs of a package whose recognition Worker has a Mailbox, all signed: host policy, registration and collector.
import { migrations } from "../../harness/launch-break-rules.ts";
import { hashJson, hashText } from "../../packages/community/common.ts";
import type { CollectorSelection } from "../../packages/recognition/collector-channel.ts";
import { registrationIngress } from "./origin-signer.ts";
import { a, recognitionBinding } from "./web2-host-setup.ts";
import { renewalFixture } from "./web2-publishing-renewal.ts";

/** `expiresAt` is the end of the host policy, in milliseconds. */
export async function collectorInstallation({ prefix = "pirate-package-test", expiresAt = Number.MAX_SAFE_INTEGER } = {}) {
  const binding = { ...recognitionBinding(), schema: "pirate.managed-recognition-binding/1" as const };
  const f = await renewalFixture(undefined, { publisher: a("5"),
    recognition: { signer: a("7"), providerBindingSha256: hashJson(binding) } });
  const publishing = f.config("offline", f.clock.now - 30, f.clock.now + 3600);
  const { origin, hostInstallationId: installationId, communityId, publisher } = f.scope;
  const profile = f.draft.configuration.policies.recognition!;
  const original = f.service.sign<CollectorSelection>({
    schema: "pirate.recognition-collector/1", communityId, installationId: f.scope.installationId,
    publisher, siteOrigin: origin, configurationSha256: publishing.registrations[0].body.configurationSha256,
    serviceOrigin: profile.origin, signer: profile.signer,
  });
  const policy = { schema: "pirate.web2-runtime-binding-policy/1", installationId, origin,
    graph: { installationId }, target: { installationId }, issuedAt: 1, expiresAt };
  function installation(primary: boolean) {
    const hostPolicy = f.host.sign({ ...policy, ingress: registrationIngress(origin, primary) });
    return { hostPolicy, trust: f.host.trust, hostPolicyHash: hashJson(hostPolicy), issuerHash: hashJson(f.host.trust) };
  }
  const body = { schema: "pirate.shared-recognition-service/1" as const, profile, binding,
    journal: { epoch: hashText("epoch"), restoreAnchorSha256: hashText("anchor") },
    communities: publishing.registrations, quotas: { service: 8, community: 2 } };
  const ordinary = { ...migrations, prefix, planId: hashText("plan"), publishing,
    recognition: f.service.sign(body), trust: f.service.trust };
  const selected = { ...ordinary, installation: installation(true),
    recognition: f.service.sign({ ...body, collector: { original } }) };
  const target = a("9");
  const practice = f.service.sign({ ...original.body, configurationSha256: hashJson({
    ...f.draft.configuration, configurationRevision: 2, learningRecords: target,
  }) });
  const withPractice = { ...publishing, privatePracticeTargets: { [communityId]: target } };
  return { ordinary, selected, other: installation(false), communityId,
    successor: { ...selected, publishing: withPractice, recognition: f.service.sign({ ...body, collector: { original, practice } }) } };
}
