#!/usr/bin/env node
/** Offline, installed second pass over an independently approved upgrade.
 * The operator pins the approval SPKI, plan and exact first-pass request bytes.
 * The plan alone does not commit to the signing admission paths. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createJSON, hash, privateDirectory, rawDigest } from "./backend-state.ts";
import {
  assertIndependentTrustAnchors, canonicalPublicKeyIdentity, readPrivateBytes, verifyRecord,
  type SignedRecord, type TrustAnchor,
} from "./installed-records.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import type { Web2LocalInstallationConfiguration } from "./web2-service.ts";
import { releaseFolders } from "./web2-upgrade-release.ts";
import type {
  Web2ApprovedReleaseRecord, Web2UpgradePrepareConfiguration, Web2UpgradeSigningRequest,
} from "./web2-upgrade-prepare.ts";

export interface SuccessorReview {
  issuerDir: string;
  prepareFile: string;
  planDigest: string;
  requestSha256: string;
  /** Exactly one: the release approver's key, or the digest of a shipped release. */
  approvalKeySha256?: string;
  shipmentSha256?: string;
}

const limit = 16 * 1024 ** 2;

function protectedRoots(policy: Web2RuntimeBindingPolicy) {
  const { target, ingress } = policy;
  return [
    policy.graph.releaseRoot, policy.bindingDirectory, dirname(policy.currentAdmissionFile),
    policy.nativeRuntimeDirectory, ingress.dataDirectory, dirname(ingress.configurationFile),
    ...Object.values(policy.graph.stateRoots), target.stateRoot, target.maintenanceDirectory,
    target.resourceDirectory, target.outputDirectory, target.dockerConfig,
    ...target.containers.flatMap(c => c.mounts.map(m => m.source)),
    ...(policy.telegram?.enabled ? [policy.telegram.stateRoot] : []),
    ...(ingress.hnsRedirect ? [dirname(ingress.hnsRedirect.tlsCertFile), dirname(ingress.hnsRedirect.tlsKeyFile)] : []),
  ];
}

export async function reviewWeb2Successor(
  input: SuccessorReview,
  trust: TrustAnchor,
  disjoint: (path: string, roots: readonly string[]) => Promise<void>,
) {
  assert(rawDigest(input.planDigest) && rawDigest(input.requestSha256) &&
    rawDigest((input.approvalKeySha256 ?? input.shipmentSha256)!) && !(input.approvalKeySha256 && input.shipmentSha256));
  // Snapshot the inputs that establish authority before the long archive and
  // installed-tree reads. Recheck them at key use and before releasing records.
  const pins = new Map<string, string>();
  async function capture<T>(path: string): Promise<T> {
    const bytes = await readPrivateBytes(path, limit);
    pins.set(path, hash(bytes));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as T;
  }
  const cfg = await capture<Web2UpgradePrepareConfiguration>(input.prepareFile);
  assert(!Object.hasOwn(cfg, "signedInputs"));
  const reviewDir = cfg.outputs.outputDirectory;
  await privateDirectory(reviewDir);
  const requestFile = join(reviewDir, "signing-request.json");
  const reviewed = await capture<Web2UpgradeSigningRequest>(requestFile);
  assert(pins.get(requestFile) === input.requestSha256 && reviewed.planDigest === input.planDigest);
  assert(reviewed.schema === "pirate.linux-web2-upgrade-signing-request/1");
  let window: { from: number; until: number };
  if (cfg.approval) {
    assert(cfg.approval.expectedTrustPublicKeySha256 === undefined ||
      cfg.approval.expectedTrustPublicKeySha256 === input.approvalKeySha256);
    const approvalTrust = await capture<TrustAnchor>(cfg.approval.trustFile);
    assertIndependentTrustAnchors(trust, approvalTrust);
    assert.equal(canonicalPublicKeyIdentity(approvalTrust), input.approvalKeySha256);
    const approval = verifyRecord(
      await capture<SignedRecord<Web2ApprovedReleaseRecord>>(cfg.approval.recordFile), approvalTrust);
    window = { from: approval.issuedAt, until: approval.restartDeadlineAt };
  } else {
    assert(input.shipmentSha256 !== undefined && cfg.release.shipmentSha256 === input.shipmentSha256);
    window = { from: cfg.candidate.issuedAt, until: cfg.release.restartDeadlineAt };
  }
  const service = await capture<Web2LocalInstallationConfiguration>(cfg.serviceConfigurationFile);
  assert.deepEqual(service.trust, trust);
  await capture(service.runtimeProfileFile);
  const serviceDir = dirname(cfg.serviceConfigurationFile);
  const backend = await capture<{
    bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
    wizardDirectory: string;
    controlDirectory: string;
    keyAuthenticationFile: string;
    managedInputsFile: string;
    keyAgent: { socket: string; web2SigningDirectory: string };
  }>(join(serviceDir, "service-secrets/backend.json"));
  const prior = verifyRecord(backend.bindingPolicy, trust);
  const binding = prior.bindingDirectory;
  await capture(prior.currentAdmissionFile);
  const original = verifyRecord(await capture<SignedRecord<{ generation: number }>>(
    join(binding, "web2-original.json")), trust);
  assert.equal(original.generation, 1);
  await capture(join(binding, "web2-launch.json"));
  if (prior.generation > 1) {
    for (const file of ["web2-original-native.json", "web2-upgrade.json", "web2-upgrade-completed.json"]) {
      await capture(join(binding, file));
    }
  }
  if (cfg.signingAdmissionsFile !== undefined) await capture(cfg.signingAdmissionsFile);
  const paths = cfg.candidate.signingAdmissionPaths ?? {
    bootstrapFile: join(reviewDir, "signed-successor-bootstrap.json"),
    bindingPolicyFile: join(reviewDir, "signed-successor-policy.json"),
  };
  const { bootstrapFile, bindingPolicyFile } = paths;
  assert(bootstrapFile !== bindingPolicyFile);
  const roots = [
    serviceDir, backend.wizardDirectory, backend.controlDirectory, dirname(backend.keyAuthenticationFile),
    dirname(backend.managedInputsFile), dirname(backend.keyAgent.socket), backend.keyAgent.web2SigningDirectory,
    ...releaseFolders(cfg),
    ...protectedRoots(prior), ...protectedRoots(reviewed.successorPolicyBody),
  ];

  // Do not write even transient preparation files into the issuer, service,
  // installation, build or independent approval directories.
  await disjoint(input.issuerDir, roots);
  await disjoint(reviewDir, [...roots, input.issuerDir]);

  // Use the installed verifier itself. Never sign a body selected by a caller
  // from a review document, even when that document repeats a valid plan ID.
  const { prepareWeb2UpgradeCandidate } = await import("./web2-upgrade-prepare.ts");
  const { assertNoInProgressWeb2Upgrade } = await import("./web2-state-preserving-upgrade.ts");
  const { assertNoInProgressRenewalOrActivationRestart } = await import("./web2-renewal-upgrade.ts");
  const temp = await mkdtemp(join(reviewDir, "issuer-"));
  let request: Web2UpgradeSigningRequest;
  try {
    await createJSON(temp, "prepare", {
      ...cfg,
      ...(cfg.approval ? { approval: { ...cfg.approval, expectedTrustPublicKeySha256: input.approvalKeySha256 } } : {}),
      candidate: { ...cfg.candidate, signingAdmissionPaths: { bootstrapFile, bindingPolicyFile } },
      outputs: { outputDirectory: join(temp, "review") },
    });
    const result = await prepareWeb2UpgradeCandidate(join(temp, "prepare.json"));
    assert(result.planDigest === input.planDigest && result.priorGeneration === prior.generation);
    assert(Number.isSafeInteger(result.targetGeneration) && result.targetGeneration === prior.generation + 1);
    const fresh = await readPrivateBytes(result.outputPaths.signingRequestFile, limit);
    assert.equal(hash(fresh), input.requestSha256);
    request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fresh)) as Web2UpgradeSigningRequest;
    assert(request.successorPolicyBody.generation === result.targetGeneration);
    assert(request.installationId === prior.installationId && request.installationId === result.installationId);
    assert.equal(request.requiredSigners.hostIssuer.spkiSha256, canonicalPublicKeyIdentity(trust));
    assert.equal(request.requiredSigners.releaseApproval?.spkiSha256, input.approvalKeySha256);
    assert.equal(request.shipmentSha256, input.shipmentSha256);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  const { successorPolicyBody: policy, successorBootstrapBody: bootstrap } = request;
  assert(bootstrap.schema === "pirate.linux-web2-bootstrap-release/1" &&
    policy.schema === "pirate.web2-runtime-binding-policy/1");
  async function current() {
    for (const [path, digest] of pins) assert.equal(hash(await readPrivateBytes(path, limit)), digest);
    for (const path of [bootstrapFile, bindingPolicyFile]) await privateDirectory(dirname(path));
    await assertNoInProgressRenewalOrActivationRestart(binding, backend.wizardDirectory);
    await assertNoInProgressWeb2Upgrade(binding);
    const now = Date.now();
    assert(window.from <= now && now < window.until &&
      policy.issuedAt <= now && now < policy.expiresAt);
  }
  return { bootstrap, policy, bootstrapFile, bindingPolicyFile, roots, current };
}

async function main(args: string[]) {
  const flags = ["--issuer-dir", "--prepare", "--plan", "--request", args.includes("--shipment") ? "--shipment" : "--approval-key"];
  assert(args.length === flags.length * 2);
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]!;
    assert(flags.includes(flag) && !values.has(flag));
    values.set(flag, args[i + 1]!);
  }
  const { signWeb2HostSuccessor } = await import("./web2-host-issuer.ts");
  const result = await signWeb2HostSuccessor({
    issuerDir: values.get("--issuer-dir")!, prepareFile: values.get("--prepare")!,
    planDigest: values.get("--plan")!, requestSha256: values.get("--request")!,
    approvalKeySha256: values.get("--approval-key"), shipmentSha256: values.get("--shipment"),
  });
  process.stdout.write(JSON.stringify(result) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2)).catch(() => {
    process.stderr.write('{"error":"web2_successor_issuer_refused"}\n');
    process.exitCode = 1;
  });
}
