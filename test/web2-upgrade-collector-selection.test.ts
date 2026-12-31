import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { canonical } from "../packages/community/common.ts";
import type { FullRelease } from "../deploy/linux/installed-release.ts";
import type { Web2HostAdmission, Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import type { Web2CollectorGraph, Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { requireUpgradeCollectorSelection, stopForStagedUpgrade } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";

const { draft } = await renewalFixture();
const { origin } = draft;
const hostname = new URL(origin).hostname;

// Independent fragments of verified records. No discussion or practice selection.
// A stale launch can carry a valid graph for a different generation. A staged
// release can agree with itself while disagreeing with the plan or installation.
// Recovery must also refuse missing, injected and partially changed selections.
function records(generation: number) {
  const installationId = "fixture";
  const durableScope = "3".repeat(64);
  const hostFingerprint = "1".repeat(64);
  const root = "/release/" + generation;
  const artifactDigest = "0x" + "4".repeat(64);
  const sourceDigest = "0x" + "5".repeat(64);
  const target = { installationId };
  const nativeRuntimeDirectory = "/runtime";
  const ingress = {
    schema: "pirate.linux-public-ingress/1", origin, upstream: "https://127.0.0.1:8443",
    upstreamServerName: hostname, upstreamCaFile: "/upstream/ca", upstreamCaSha256: "6".repeat(64),
    executable: "/bin/ingress", executableSha256: "7".repeat(64), configurationFile: "/etc/ingress",
    dataDirectory: "/data", httpPort: 80, httpsPort: 443,
    tls: {
      kind: "hns-primary", placement: { ipv4: "192.0.2.1", ipv6: null, hostFingerprint },
      entrance: { hnsHostname: hostname, tlsCertFile: "/leaf/cert", tlsKeyFile: "/leaf/key",
        tlsCertSha256: "8".repeat(64), allowedSpkiSha256: ["9".repeat(64)] },
    },
  };
  const targetDigest = createHash("sha256").update(canonical({ target, ingress, nativeRuntimeDirectory })).digest("hex");
  const policy = {
    schema: "pirate.web2-runtime-binding-policy/1", generation, installationId, hostFingerprint, origin,
    target, ingress, nativeRuntimeDirectory, graph: { installationId, durableScope, releaseRoot: root },
    bootstrapArtifactDigest: artifactDigest, bootstrapSourceDigest: sourceDigest,
  } as unknown as Web2RuntimeBindingPolicy;
  const plan = {
    schema: "pirate.linux-web2-install-plan/1", generation, installationId, hostFingerprint, durableScope,
    targetDigest, releaseArtifactDigest: artifactDigest, releaseSourceDigest: sourceDigest, draft,
  } as Web2InstallPlan;
  const graph = {
    installationId, durableScope, releaseRoot: root, recognitionCollector: { generation, targetDigest },
  } as unknown as Web2CollectorGraph;
  const release = { schema: "pirate.complete-linux-web2-release/1", root, artifactDigest, sourceDigest, graph } as FullRelease;
  return { policy, plan, release, graph };
}

test("only the matching installed generation can supply the launch or rollback selection", () => {
  for (const generation of [1, 2, 4]) {
    const { policy, plan, release, graph } = records(generation);
    requireUpgradeCollectorSelection(policy, plan, release, generation);
    assert.throws(() => requireUpgradeCollectorSelection(policy, plan, release, generation + 1),
      /web2_upgrade_collector_release_changed/);
    graph.recognitionCollector = records(generation + 1).graph.recognitionCollector;
    assert.throws(() => requireUpgradeCollectorSelection(policy, plan, release, generation),
      /web2_collector_selection_changed/);
    delete graph.recognitionCollector;
    assert.throws(() => requireUpgradeCollectorSelection(policy, plan, release, generation),
      /web2_collector_policy_changed/);
  }
});

test("a staged or completed release without discussion needs the actual plan and release target", () => {
  const { policy, plan, release, graph } = records(2);
  for (const changed of [
    { generation: 1 }, { targetDigest: "a".repeat(64) }, { hostFingerprint: "b".repeat(64) },
    { durableScope: "c".repeat(64) }, { installationId: "other" },
    { releaseArtifactDigest: "changed" }, { releaseSourceDigest: "changed" },
  ]) assert.throws(() => requireUpgradeCollectorSelection(policy, { ...plan, ...changed }, release, 2),
    /web2_(upgrade_)?collector_/);
  for (const changed of [{ artifactDigest: "changed" }, { sourceDigest: "changed" }, { root: "/other" }])
    assert.throws(() => requireUpgradeCollectorSelection(policy, plan, { ...release, ...changed }, 2),
      /web2_(upgrade_)?collector_/);
  graph.recognitionCollector!.targetDigest = "f".repeat(64);
  assert.throws(() => requireUpgradeCollectorSelection(policy,
    { ...plan, targetDigest: "f".repeat(64) }, release, 2), /web2_collector_selection_changed/);
});

test("ordinary recovery neither requires nor accepts collector metadata", () => {
  const { policy, plan, release, graph } = records(1);
  policy.ingress.tls = { kind: "local-fixture-ca" };
  assert.throws(() => requireUpgradeCollectorSelection(policy, plan, release, 1), /web2_collector_policy_required/);
  delete graph.recognitionCollector;
  requireUpgradeCollectorSelection(policy, plan, release, 1);
});

// A previous attempt can have the same target and generation, but a different
// admission window. Neither the first stop nor its retry may touch the writer.
// Exercise the stop transition with verified bodies and a recording controller.
test("staged primary without discussion refuses an earlier admission before stopping", async () => {
  const { policy, plan, release } = records(2);
  policy.issuedAt = 200;
  policy.expiresAt = 400;
  plan.planId = "web2-fixture";
  const { installationId: directoryInstallationId, communityId } = plan.draft.enrollment;
  const current: Web2HostAdmission = {
    schema: "pirate.linux-web2-host-admission/1",
    installationId: plan.installationId, directoryInstallationId, communityId,
    generation: 2, issuedAt: 210, expiresAt: 400, hostFingerprint: plan.hostFingerprint,
    releaseArtifactDigest: release.artifactDigest, targetDigest: plan.targetDigest,
    draftDigest: createHash("sha256").update(canonical(plan.draft)).digest("hex"), revokedPlanIds: [],
  };
  const effects: string[] = [];
  const replay = (phase: "staged" | "stopping" | "stopped", admission: Web2HostAdmission, at = 250) =>
    stopForStagedUpgrade({
      phase, policy, plan, admission, now: () => at,
      advance: async (next) => { effects.push(next); },
      reclaim: async () => { effects.push("reclaim"); },
      // A stop still in progress must not be journaled as stopped.
      stop: async () => {
        await new Promise<void>(resolve => setImmediate(resolve));
        effects.push("stop");
      },
    });
  requireUpgradeCollectorSelection(policy, plan, release, 2);
  const earlier = { ...current, issuedAt: 100, expiresAt: 180 };
  const refusal = /web2_upgrade_collector_admission_changed/;
  for (const phase of ["staged", "stopping"] as const) {
    await assert.rejects(replay(phase, earlier), refusal);
    assert.deepEqual(effects, []);
  }
  for (const changed of [
    { issuedAt: 199 }, { issuedAt: 251 }, { issuedAt: 210.5 },
    { expiresAt: 390 }, { expiresAt: 401 }, { generation: 3 },
    { installationId: "other" }, { targetDigest: "a".repeat(64) }, { hostFingerprint: "b".repeat(64) },
    { releaseArtifactDigest: "other" },
    { communityId: "0x33" }, { directoryInstallationId: "0x44" }, { draftDigest: "0".repeat(64) },
    { revokedPlanIds: [plan.planId] }, { revokedPlanIds: ["other"] }, { extra: true },
  ] satisfies (Partial<Web2HostAdmission> & { extra?: boolean })[]) {
    await assert.rejects(replay("staged", { ...current, ...changed }), refusal);
  }
  await assert.rejects(replay("staged", current, 400), refusal);
  assert.deepEqual(effects, []);
  await replay("staged", current, 210);
  assert.deepEqual(effects, ["stopping", "stop", "stopped"]);
  effects.length = 0;
  await replay("stopping", current, 399);
  assert.deepEqual(effects, ["reclaim", "stop", "stopped"]);
  effects.length = 0;
  await replay("stopped", current);
  assert.deepEqual(effects, []);
});

test("ordinary staged upgrade keeps its stop sequence without a collector admission", async () => {
  const { policy, plan } = records(2);
  policy.ingress.tls = { kind: "local-fixture-ca" };
  const effects: string[] = [];
  await stopForStagedUpgrade({
    phase: "staged", policy, plan, admission: undefined, now: () => assert.fail("unexpected clock read"),
    advance: async (next) => { effects.push(next); },
    reclaim: async () => assert.fail("unexpected retry"),
    stop: async () => { effects.push("stop"); },
  });
  assert.deepEqual(effects, ["stopping", "stop", "stopped"]);
});
