import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { LinuxWeb2Draft } from "../packages/community-setup/linux-web2-profile.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { canonical } from "../packages/community/common.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import { upgradeSigningGuard } from "../deploy/linux/web2-upgrade-agent.ts";
import {
  applyWeb2PolicyFeatures, requireWeb2CollectorGraph,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";

// A redirect or a lookalike origin must not change ordinary release bytes.
// Test both inputs to the release builder, then the independent issuer check.
// A missing policy, a substituted target or generation, an invalid template,
// and a dropped, supplied or stale selection must all fail closed.
const origin = "https://music.example";
const hostFingerprint = "1".repeat(64);
const preassignedCommunityKey = "0x2222222222222222222222222222222222222222222222222222222222222222";
const communityId = directoryInstanceId(6343, preassignedCommunityKey);
const learning = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const draft = {
  origin, enrollment: { communityId, profile: { communityKey: preassignedCommunityKey } },
  configuration: { configurationRevision: 1, learningRecords: "0x" + "0".repeat(40), communityId },
} as unknown as LinuxWeb2Draft;
const base = {
  installationId: "fixture", durableScope: "3".repeat(64), directoryRuntimeBinding: "{}",
  stateRoots: { scheduler: "/scheduler" },
  maintenanceConfiguration: { version: 1, scope: "3".repeat(64), name: "clock",
    intervalSeconds: 300, retryDelaySeconds: 10, leaseMs: 30000 },
  applicationBindings: [], secretBindings: [], actors: [],
} as unknown as NativeGraph;
const bootstrap = { artifactDigest: "0x" + "4".repeat(64), sourceDigest: "0x" + "5".repeat(64) };

function primary() {
  const { directoryRuntimeBinding, ...graph } = structuredClone(base);
  return {
    schema: "pirate.web2-runtime-binding-policy/1", generation: 1, origin, hostFingerprint,
    graph, installationId: graph.installationId, target: { installationId: graph.installationId },
    bootstrapArtifactDigest: bootstrap.artifactDigest, bootstrapSourceDigest: bootstrap.sourceDigest,
    nativeRuntimeDirectory: "/runtime", preassignedCommunityKey,
    ingress: {
      schema: "pirate.linux-public-ingress/1", origin, upstream: "https://127.0.0.1:8443",
      upstreamServerName: "music.example", upstreamCaFile: "/upstream/ca", upstreamCaSha256: "6".repeat(64),
      executable: "/bin/ingress", executableSha256: "7".repeat(64), configurationFile: "/etc/ingress",
      dataDirectory: "/data", httpPort: 80, httpsPort: 443,
      tls: {
        kind: "hns-primary", placement: { ipv4: "192.0.2.1", ipv6: null, hostFingerprint },
        entrance: { hnsHostname: "music.example", tlsCertFile: "/leaf/cert", tlsKeyFile: "/leaf/key",
          tlsCertSha256: "8".repeat(64), allowedSpkiSha256: ["9".repeat(64)] },
      },
    },
  } as unknown as Web2RuntimeBindingPolicy;
}

function admission(p: Web2RuntimeBindingPolicy) {
  return { generation: p.generation, hostFingerprint, durableScope: base.durableScope,
    targetDigest: createHash("sha256").update(canonical({
      target: p.target, ingress: p.ingress, nativeRuntimeDirectory: p.nativeRuntimeDirectory,
    })).digest("hex") };
}

test("ordinary installation, even with a redirect or template, keeps identical graph bytes", () => {
  const p = primary();
  const tls = p.ingress.tls;
  assert(tls.kind === "hns-primary");
  p.ingress.tls = { kind: "public-acme", directory: "https://ca.example/directory" };
  for (const redirect of [false, true]) {
    if (redirect) p.ingress.hnsRedirect = { ...tls.entrance, hnsHostname: "alias.example" };
    p.privatePracticeTemplate = template();
    const graph = applyWeb2PolicyFeatures(base, p, draft);
    assert.equal(JSON.stringify(graph), JSON.stringify(base));
    requireWeb2CollectorGraph(p, graph, admission(p), bootstrap);
    requireWeb2CollectorGraph(undefined, graph, undefined, bootstrap);
  }
});

function template(revision = 2) {
  return {
    schema: "pirate.web2-private-practice-policy/1",
    dance: { policy: { configurationRevision: revision },
      source: { pin: { learningRecords: learning }, domain: { communityId } } },
  } as unknown as NonNullable<Web2RuntimeBindingPolicy["privatePracticeTemplate"]>;
}

test("a primary pins only the original until its policy approves a practice target", () => {
  const p = primary();
  const first = applyWeb2PolicyFeatures(base, p, draft);
  assert.deepEqual(first, { ...base, recognitionCollector: {
    generation: 1, targetDigest: admission(p).targetDigest,
  } });
  requireWeb2CollectorGraph(p, first, admission(p), bootstrap);
  p.privatePracticeTemplate = template();
  for (const generation of [1, 2]) {
    p.generation = generation;
    const graph = applyWeb2PolicyFeatures(structuredClone(base), p, draft);
    const digest = createHash("sha256").update(canonical(p.privatePracticeTemplate)).digest("hex");
    assert.deepEqual(graph, { ...base, recognitionCollector: {
      generation, targetDigest: admission(p).targetDigest,
      expectedLearningRecords: learning, privatePracticeDigest: "0x" + digest,
    } });
    requireWeb2CollectorGraph(p, graph, admission(p), bootstrap);
    assert.throws(() => requireWeb2CollectorGraph(p, first, admission(p), bootstrap));
  }
  assert(!Object.hasOwn(base, "recognitionCollector"));
});

test("a learning-only template fixes the same second revision without activating it", () => {
  const p = primary();
  p.privatePracticeTemplate = {
    schema: "pirate.web2-private-practice-policy/1", learning: { contract: learning },
  } as NonNullable<Web2RuntimeBindingPolicy["privatePracticeTemplate"]>;
  const graph = applyWeb2PolicyFeatures(base, p, draft);
  assert.equal(graph.recognitionCollector?.expectedLearningRecords, learning);
  assert.deepEqual(graph.applicationBindings, []);
  p.privatePracticeTemplate.dance = template().dance;
  p.privatePracticeTemplate.dance!.source.pin.learningRecords = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  assert.throws(() => applyWeb2PolicyFeatures(base, p, draft));
});

test("the release issuer requires the independent policy and its exact primary projection", () => {
  const p = primary();
  const plan = admission(p);
  const graph = applyWeb2PolicyFeatures(base, p, draft);
  assert.throws(() => requireWeb2CollectorGraph(undefined, graph, plan, bootstrap));
  assert.throws(() => requireWeb2CollectorGraph(p, graph, undefined, bootstrap));
  assert.throws(() => requireWeb2CollectorGraph(p, base, plan, bootstrap));
  assert.throws(() => requireWeb2CollectorGraph(p, graph, { ...plan, generation: 2 }, bootstrap));
  assert.throws(() => requireWeb2CollectorGraph(p, graph, { ...plan, targetDigest: "f".repeat(64) }, bootstrap));
  assert.throws(() => requireWeb2CollectorGraph(p, graph, plan, { ...bootstrap, sourceDigest: "changed" }));
  const extra = { ...graph, recognitionCollector: { ...graph.recognitionCollector, enabled: true } };
  assert.throws(() => requireWeb2CollectorGraph(p, extra, plan, bootstrap));
  p.ingress.tls = { kind: "local-fixture-ca" };
  assert.throws(() => requireWeb2CollectorGraph(p, graph, admission(p), bootstrap));
});

test("generation one retains the opening selection even if a replacement policy passes the target check", async () => {
  // Model the two verified bodies on either side of a file replacement.
  // The guard must accept the original, refuse a new address or template
  // digest, and refuse an omitted selection before its generation-one return.
  const opened = primary();
  opened.privatePracticeTemplate = {
    schema: "pirate.web2-private-practice-policy/1", learning: { contract: learning, study: true },
  } as NonNullable<Web2RuntimeBindingPolicy["privatePracticeTemplate"]>;
  const plan = admission(opened);
  const { beforeSign } = await upgradeSigningGuard({
    installationId: base.installationId, trust: { keyId: "fixture", spki: "" },
    registrationAuthority: { registrar: learning, registrarRevision: "1", maxSafeBlockAgeSeconds: "60" },
    bindingPolicyFile: "/unused/policy", bootstrapFile: "/unused/bootstrap",
  }, opened, Date.now, "0".repeat(64));
  const check = (graph: NativeGraph) => beforeSign(1, {
    schema: "pirate.complete-linux-web2-release/1", ...bootstrap, requiredRoles: [], graph,
  });
  await check(applyWeb2PolicyFeatures(base, opened, draft));
  for (const change of [{ contract: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, { karaoke: true }]) {
    const replacement = structuredClone(opened);
    Object.assign(replacement.privatePracticeTemplate!.learning!, change);
    assert.deepEqual(admission(replacement), plan);
    const graph = applyWeb2PolicyFeatures(base, replacement, draft);
    requireWeb2CollectorGraph(replacement, graph, plan, bootstrap);
    await assert.rejects(check(graph), /web2_collector_selection_changed/);
  }
  await assert.rejects(check(base), /web2_collector_policy_changed/);
});

test("no direct selection, misplaced primary, static practice or unsupported successor", () => {
  const p = primary();
  const supplied = { ...base, recognitionCollector: null };
  assert.throws(() => applyWeb2PolicyFeatures(supplied, p, draft));
  assert.throws(() => applyWeb2PolicyFeatures(base, { ...p, graph: supplied }, draft));
  assert.throws(() => applyWeb2PolicyFeatures(base, { ...p, hostFingerprint: "f".repeat(64) }, draft));
  assert.throws(() => applyWeb2PolicyFeatures(base, { ...p, origin: "https://other.example" }, draft));
  assert.throws(() => applyWeb2PolicyFeatures(base, { ...p, privatePractice: template() }, draft));
  assert.throws(() => applyWeb2PolicyFeatures(base, p, {
    ...draft, configuration: { ...draft.configuration, configurationRevision: 2 },
  }));
  p.privatePracticeTemplate = template(3);
  assert.throws(() => applyWeb2PolicyFeatures(base, p, draft));
  p.privatePracticeTemplate = template();
  assert.throws(() => applyWeb2PolicyFeatures(base, p, {
    ...draft, enrollment: { ...draft.enrollment, communityId: ("0x" + "9".repeat(64)) as `0x${string}` },
  }));
  delete p.preassignedCommunityKey;
  assert.throws(() => applyWeb2PolicyFeatures(base, p, draft));
  p.preassignedCommunityKey = preassignedCommunityKey;
  p.privatePracticeTemplate.dance!.source.pin.learningRecords = "0x0000000000000000000000000000000000000000";
  assert.throws(() => applyWeb2PolicyFeatures(base, p, draft));
});
