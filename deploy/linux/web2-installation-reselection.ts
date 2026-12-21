import { lstat, readFile, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { LinuxWeb2Draft, LinuxWeb2PlanSummary } from "../../packages/community-setup/linux-web2-profile.ts";
import { verifyAccountTypedData } from "../../packages/community/account-signature-verifier.ts";
import { canonical, CommunityError, insist, object } from "../../packages/community/common.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import { enrollmentTypedData, parseEnrollment } from "../../packages/community/hosted-enrollment.ts";
import { unsignedInstallationPlanCommitment, installationPlanCommitmentTypedData, type Web2InstallationPlanCommitment } from "../../packages/community/web2-installation-commitment.ts";
import { processIdentity, privateDirectory, sameProcess } from "./backend-state.ts";
import { canonicalDigest, evidenceId, readPrivateJSON, verifyRecord, type SignedRecord, type TrustAnchor } from "./installed-records.ts";
import type { createLocalController } from "./local-target-controller.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import { authenticateWeb2Enrollment, type Web2ChainAuthority, type Web2EnrollmentEvidence } from "./web2-profile-authority.ts";
import { web2TargetDigest, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

/** Check the old approvals at the transaction's block. They identify the retained
 * original only. They do not authorize a new enrollment or installation. */
export async function authenticateReselection(
  chain: Web2ChainAuthority, draft: LinuxWeb2Draft, commitment: Web2InstallationPlanCommitment,
) {
  const reg = draft.enrollment.operations.find(op => op.kind === "registration");
  insist(draft.authorization && reg?.state === "consumed" && reg.transactionHash && reg.receipt,
    "registration_not_confirmed", 409);
  const e = parseEnrollment(draft.authorization.enrollment);
  const { schema, controllerSignature, ...binding } = commitment;
  insist(e.id === draft.enrollment.enrollmentId && binding.enrollmentId === e.id &&
    binding.installationId === e.plan.profile.installationId && binding.communityId === e.plan.profile.communityId &&
    canonical(e.plan.config) === canonical(draft.configuration) && e.plan.uri === draft.enrollment.configurationUri &&
    e.plan.registrar === chain.registrar && e.plan.registrarRevision === chain.registrarRevision,
    "web2_original_changed", 409);
  const evidence = await authenticateWeb2Enrollment({ ...chain, initialSetup: false }, draft);
  const receipt = object(reg.receipt);
  insist(receipt.transactionHash === evidence.transactionHash && receipt.blockHash === evidence.registrationBlockHash &&
    receipt.blockNumber === evidence.registrationBlock, "web2_original_changed", 409);
  const blockNumber = BigInt(evidence.registrationBlock), address = draft.configuration.controller;
  const [enrollmentValid, planValid] = await Promise.all([
    verifyAccountTypedData(chain.client, { address, blockNumber, data: enrollmentTypedData(e),
      signature: draft.authorization.controllerSignature }),
    verifyAccountTypedData(chain.client, { address, blockNumber, data: installationPlanCommitmentTypedData(e.plan.profile, binding),
      signature: controllerSignature }),
  ]);
  insist(enrollmentValid && planValid, "controller_proof_invalid", 403);
  insist((await chain.client.getBlock({ blockNumber })).hash === evidence.registrationBlockHash,
    "install_chain_reorganized", 503);
}

/** New approval uses fresh canonical state, independently of enrollment expiry.
 * The draft, plan summary and current registration evidence come from the host. */
export async function checkRegisteredInstallApproval(chain: Web2ChainAuthority, draft: LinuxWeb2Draft,
  plan: LinuxWeb2PlanSummary, commitment: Web2InstallationPlanCommitment, evidence: Web2EnrollmentEvidence) {
  const enrollment = draft.enrollment;
  const { schema, controllerSignature, ...binding } = commitment;
  const expected = unsignedInstallationPlanCommitment({ enrollmentId: enrollment.enrollmentId,
    installationId: enrollment.installationId, communityId: enrollment.communityId, ...plan.binding });
  insist(evidence.transactionHash === plan.summary.registrationTransaction &&
    canonical(binding) === canonical(expected), "web2_installation_review_changed", 409);
  const blockNumber = BigInt("includedBlock" in evidence ? evidence.includedBlock : evidence.safeBlock);
  const blockHash = "includedBlockHash" in evidence ? evidence.includedBlockHash : evidence.safeBlockHash;
  const valid = await verifyAccountTypedData(chain.client, { address: draft.configuration.controller,
    data: installationPlanCommitmentTypedData(parseWeb2ProfileDocument(enrollment.profile), expected),
    blockNumber, signature: controllerSignature });
  const block = await chain.client.getBlock({blockNumber}), now = chain.now();
  insist(
    block.hash === blockHash && block.timestamp <= now,
    "install_safe_view_unavailable",
    503,
  );
  if (now - block.timestamp > chain.maxSafeBlockAgeSeconds) {
    const error = new CommunityError("install_safe_view_unavailable", 503);
    error.cause = {
      reason: "safe_block_stale",
      evaluatedAt: now,
      safeBlockAgeSeconds: now - block.timestamp,
    };
    throw error;
  }
  insist(valid, "controller_proof_invalid", 403);
}

const retired = "web2_installation_retirement_required";
async function absent(path: string) {
  await privateDirectory(dirname(path));
  try { await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  insist(false, retired, 409);
}

function writableMounts(policy: Web2RuntimeBindingPolicy) {
  return [...new Set(policy.target.containers.flatMap(container =>
    container.mounts.filter(mount => !mount.readOnly).map(mount => mount.source)))].sort();
}

/** The successor issuer selects the exact historical signed record. Its dates
 * were for running that generation; it is read here only as an inventory.
 * Archive contents and their custody are proved separately by the operator. */
export async function checkRetiredWeb2Target(
  policy: Web2RuntimeBindingPolicy, prior: LinuxWeb2PlanSummary | number, trust: TrustAnchor,
  retainedFiles: ReadonlySet<string> = new Set(),
) {
  const file = policy.retiredBindingPolicyFile, digest = policy.retiredBindingPolicyDigest;
  insist(typeof file === "string" && isAbsolute(file) && typeof digest === "string" &&
    /^[a-f0-9]{64}$/.test(digest), retired, 409);
  const record = await readPrivateJSON<SignedRecord<Web2RuntimeBindingPolicy>>(file);
  insist(canonicalDigest(record) === digest, retired, 409);
  const old = verifyRecord(record, trust);
  const ingress = publicIngressFrom(old.ingress);
  insist(old.schema === "pirate.web2-runtime-binding-policy/1" &&
    old.target.installationId === old.installationId &&
    old.graph.installationId === old.installationId && old.bindingDirectory === old.graph.stateRoots.configuration &&
    ingress.origin === old.origin, retired, 409);
  if (typeof prior === "number") {
    // The Wizard already retained the digest of this exact successor policy,
    // including the digest of its issuer-signed historical inventory.
    insist(old.generation === prior, retired, 409);
  } else {
    const binding = prior.binding;
    insist(old.installationId === prior.installationId && old.generation === binding.generation &&
      old.graph.durableScope === binding.durableScope && old.hostFingerprint === binding.hostFingerprint &&
      old.origin === prior.summary.origin && old.bootstrapArtifactDigest === binding.releaseArtifactDigest &&
      old.bootstrapSourceDigest === binding.releaseSourceDigest &&
      web2TargetDigest(old.target, ingress, old.nativeRuntimeDirectory) === binding.targetDigest, retired, 409);
  }
  // The caller inspected all Docker mounts touching the successor's writable
  // roots. They must cover the same paths on the same daemon as the prior target.
  insist(policy.installationId === old.installationId && policy.generation > old.generation &&
    policy.graph.durableScope === old.graph.durableScope && policy.hostFingerprint === old.hostFingerprint &&
    policy.origin === old.origin && policy.target.daemonId === old.target.daemonId &&
    policy.target.stateRoot === old.target.stateRoot &&
    canonical(writableMounts(policy)) === canonical(writableMounts(old)), retired, 409);
  await checkVacatedTarget(old, retainedFiles);
  await checkVacatedTarget(policy, retainedFiles);
}

export async function checkWeb2CutoverHost(
  controller: Awaited<ReturnType<typeof createLocalController>>, policy: Web2RuntimeBindingPolicy,
  prior: LinuxWeb2PlanSummary | number, trust: TrustAnchor, retainedFiles = new Set<string>(),
  created = false,
) {
  const host = await controller.inspectHost(AbortSignal.timeout(45000));
  insist(host.supported && host.fingerprint === policy.hostFingerprint, retired, 409);
  const expectedIds: string[] = [];
  for (const { actual, spec } of host.resources) {
    if (created) {
      // Docker has created this exact recorded container, but its native
      // application has never started. No durable application bytes belong to it.
      insist(actual?.State.Status === "created" && !actual.State.Running, retired, 409);
      expectedIds.push(actual.Id);
      retainedFiles.add(join(policy.target.resourceDirectory, evidenceId(spec.key) + ".json"));
    } else insist(actual === null, retired, 409);
  }
  const labelled = await controller.command(["container", "ls", "--all", "--quiet", "--no-trunc", "--filter",
    "label=io.pirate.installation=" + policy.installationId], AbortSignal.timeout(45000));
  const ids = labelled.text.trim().split(/\s+/).filter(Boolean).sort();
  insist(canonical(ids) === canonical(expectedIds.sort()), retired, 409);
  await checkRetiredWeb2Target(policy, prior, trust, retainedFiles);
}

async function checkVacatedTarget(policy: Web2RuntimeBindingPolicy, retainedFiles: ReadonlySet<string>) {
  const checkAbsent = async (path: string) => {
    if (!retainedFiles.has(path)) await absent(path);
  };
  const configuration = policy.bindingDirectory;
  for (const name of ["web2-binding-intent", "web2-bound-runtime", "web2-original", "web2-launch",
    "web2-start-intent", "web2-ingress-wait-observation"])
    await checkAbsent(join(configuration, name + ".json"));
  await checkAbsent(policy.currentAdmissionFile);
  await checkAbsent(join(dirname(policy.currentAdmissionFile), "web2-publishing-activation.json"));
  await checkAbsent(join(dirname(policy.currentAdmissionFile), "web2-private-practice-activation.json"));
  await checkAbsent(join(policy.target.maintenanceDirectory, "maintenance-guard.json"));
  for (const spec of policy.target.containers)
    await checkAbsent(join(policy.target.resourceDirectory, evidenceId(spec.key) + ".json"));

  const roots = policy.graph.stateRoots;
  for (const role of new Set(["database", "objects", "jobs", "scheduler", "readiness",
    ...policy.graph.actors.map(actor => actor.role), ...(roots.reconciliation ? ["reconciliation"] : []),
    ...(Object.hasOwn(roots, "private-study") ? ["private-study"] : [])])) {
    const root = roots[role];
    insist(root, retired, 409);
    await privateDirectory(root);
    insist((await readdir(root)).length === 0, retired, 409);
  }
  await privateDirectory(policy.nativeRuntimeDirectory);
  insist(!(await readdir(policy.nativeRuntimeDirectory)).some(name => name.startsWith("boot-")), retired, 409);
  for (const writer of policy.target.hostWriters)
    insist(!sameProcess(writer, await processIdentity(writer.hostPid)), retired, 409);

  const ports = new Set([policy.ingress.httpPort, policy.ingress.httpsPort,
    ...policy.target.containers.flatMap(container => container.ports.map(port => port.host))]);
  for (const family of ["tcp", "tcp6"]) {
    const [header, ...rows] = (await readFile("/proc/net/" + family, "utf8")).trim().split("\n");
    insist(header?.includes("local_address"), retired, 409);
    for (const row of rows) {
      const [,local,,state] = row.trim().split(/\s+/);
      insist(local && state && /^[a-f0-9]+:[a-f0-9]{4}$/i.test(local), retired, 409);
      insist(state !== "0A" || !ports.has(parseInt(local.slice(-4), 16)), retired, 409);
    }
  }
}
