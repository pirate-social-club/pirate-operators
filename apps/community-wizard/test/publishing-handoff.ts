import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashJson, hashText } from "../../../packages/community/common.ts";
import type { DriverEvent, DriverInput } from "../../../harness/wizard-driver-protocol.ts";

// Simulated prior operator receipts for the real resume flow. The registered
// host, enrollment, original preparation and their identities come from HTTP.
export function publishingHandoff(dir: string, v: Record<string, any>) {
  const s = v.selection, p = v.installPlan, m = v.challenge.message;
  const { installationId, planId, planDigest } = p;
  const { transactionHash, blockHash, blockNumber } = v.enrollment.operations[0].receipt;
  const binding = {
    scope: "service-wide", origin: s.origin, controller: s.controller, publisher: s.publisher,
    serviceOrigin: v.policy.serviceOrigin, hostInstallationId: installationId, communityId: s.communityId,
    directoryInstallationId: s.installationId, chainId: 6343, directory: v.challenge.domain.verifyingContract,
    communityKey: m.communityKey, enrollmentId: m.enrollmentId, configUri: s.configurationUri,
    commitment: m.registrationCommitment, policyHash: m.policyHash, noticeSha256: m.noticeSha256,
  };
  const identity = hashJson({
    selection: s, plan: p, challenge: v.challenge, publisher: v.serverPublisher, signingOrigin: v.signingOrigin,
    policy: v.policy, practice: v.activation !== null, dns: v.dns,
  });
  const original = { installationId, planId, planDigest, binding, identity, transactionHash, blockHash,
    blockNumber, enrollmentDigest: hashJson(v.enrollment) };
  const record = { schema: "pirate.wizard-driver-handoff/1", step: "delivery", original };
  const checkpoint = hashJson(record);
  const commitment = hashText("fixture commitment");
  const evidenceDigest = hashText("fixture evidence");
  const handback = { schema: "pirate.managed-install-handback/1", installationId, serviceStopped: true,
    agentStopped: true, leaseReleased: true, evidenceDigest };
  const files = { recordDigest: hashText("fixture record"), credentialDigest: hashText("fixture role") };
  const sealDigest = hashText("fixture seal");
  const { selectionDigest, grant } = v.publishing.selection;
  const scope = { installationId, planId, planDigest, transactionHash, communityId: s.communityId,
    selectionDigest, grantSha256: grant.sha256, admissionReference: "explicit-local-fixture-admission",
    pinCustody: "community", profileHash: hashText("fixture profile") };
  const write = (name: string, value: unknown) =>
    writeFileSync(join(dir, name + ".json"), JSON.stringify(value), { flag: "wx", mode: 0o600 });
  write("delivery", record);
  write("delivery-ready", {
    checkpoint, scope, handback, seal: { action: "seal", commitment, sealDigest },
    delivery: { commitment, sealDigest, handbackDigest: hashJson(handback), ...files },
    restart: { ...files, agentStartedFirst: true, serviceRunning: true, agentRunning: true, evidenceDigest },
  });
  const prompt = join(dir, "publishing-prompt.json");
  return {
    input: (): DriverInput => ({ mode: "resume", pairingCode: "fixture", handoffDirectory: dir, checkpoint, commitment }),
    spent: () => existsSync(prompt),
    matches: () => readFileSync(prompt, "utf8") === readFileSync(join(dir, "publishing-prepared.json"), "utf8"),
    health(event: DriverEvent) {
      if (event.event === "hold" && event.step === "health")
        write("health-ready", { checkpoint: event.checkpoint, scope,
          attach: { action: "attach", commitment }, health: { action: "health", commitment } });
    },
  };
}
