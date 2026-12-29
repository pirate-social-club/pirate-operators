/** The owner's one approval of an upgrade, on the paired page they already use.
 * This process belongs to the new release and runs beside the live old one. It
 * holds no key, changes nothing installed and writes only its own records. */
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { createPublicClient, http, type Address, type Hex, type PublicClient } from "viem";
import { verifyAccountTypedData } from "../../packages/community/account-signature-verifier.ts";
import { exact, hashJson, insist, object } from "../../packages/community/common.ts";
import { parsePolicyDocument } from "../../packages/community/hosted-enrollment.ts";
import { parseWeb2ProfileDocument } from "../../packages/community/web2-directory.ts";
import {
  installationPlanCommitmentTypedData,
  parseInstallationPlanCommitment,
  unsignedInstallationPlanCommitment,
  type Web2InstallationPlanCommitment,
} from "../../packages/community/web2-installation-commitment.ts";
import { createJSON, hash, privateDirectory } from "./backend-state.ts";
import {
  assertIndependentTrustAnchors,
  canonicalDigest,
  canonicalPublicKeyIdentity,
  readPrivateBytes,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import type { Web2BootstrapRelease } from "./installed-release.ts";
import { defaultPairedOperatorClock, type PairedOperatorClock } from "./paired-operator-session.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import { readSignedWeb2EnsMirrorAdmission } from "./web2-ens-mirror.ts";
import { replacePrivateFile, servePairedPage } from "./web2-paired-page.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import { web2TargetDigest, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { describeUpgrade, type Web2UpgradeApprovalView } from "./web2-upgrade-approval-view.ts";
import { releaseFolders } from "./web2-upgrade-release.ts";
import { assertNoInProgressRenewalOrActivationRestart } from "./web2-renewal-upgrade.ts";
import type { Web2LocalInstallationConfiguration } from "./web2-service.ts";
import { assertNoInProgressWeb2Upgrade } from "./web2-state-preserving-upgrade.ts";
import {
  prepareWeb2UpgradeCandidate,
  type Web2ApprovedReleaseRecord,
  type Web2UpgradePrepareConfiguration,
  type Web2UpgradeSigningRequest,
} from "./web2-upgrade-prepare.ts";

const MAX = 16 * 1024 ** 2;
const APPROVAL = "owner-approval";
const CONFIG = "pirate.web2-upgrade-approval-page/1";
const ENVELOPE = "pirate.web2-upgrade-owner-approval/1";
export { OWNER_ACCESS_FILE } from "./web2-paired-page.ts";
const CHAIN_LATE = "web2_upgrade_approval_chain_late";
/** A tracked file, so every build ships it and the release digest covers it. */
export const RELEASE_NOTE = "source/deploy/linux/RELEASE-NOTE.txt";

export type Web2UpgradeGiveUpLiveCode =
  | "web2_live_paid_capture_active"
  | "web2_live_paid_replay_unsettled"
  | "web2_live_capture_active";

export interface Web2UpgradeGiveUpLive {
  id: string;
  code: Web2UpgradeGiveUpLiveCode;
  paid: boolean;
  state: "preparing" | "live" | "ended" | null;
  replayUntil: string | null;
  storageFundingUntil: null;
  paymentState: "none" | "releasable" | "spent" | "unknown";
  activeUpload?: boolean;
  consequences: string[];
  approvalNonce: string;
}

export interface Web2UpgradeOwnerApprovalGiveUpLive {
  id: string;
  code: Web2UpgradeGiveUpLiveCode;
  consequenceSha256: string;
  approvalNonce: string;
}

export interface Web2UpgradeApprovalConfiguration {
  schema: typeof CONFIG;
  /** The first preparation pass and the digests the upgrade command kept. */
  prepareFile: string;
  prepareSha256: string;
  /** Exactly one of these two, from the operator and not from a file here: the
   * release approver's key, or the digest of a shipped release. */
  expectedTrustPublicKeySha256?: string;
  shipmentSha256?: string;
  planDigest: string;
  requestSha256: string;
  reviewSha256: string;
  /** Private folder for the access file, the pairing record and the approval. */
  directory: string;
  frontPort: number;
  innerPort: number;
  /** How the operator reaches this server, when known. */
  ssh?: { destination: string; port: number };
  /** Only when giving up one named blocking Live on a proven-down site: shown
   * to the owner and bound into a fresh approval for this exact run. */
  giveUpLive?: Web2UpgradeGiveUpLive;
}

export interface Web2UpgradeOwnerApproval {
  schema: typeof ENVELOPE;
  installationId: string;
  priorGeneration: number;
  generation: number;
  planDigest: string;
  requestSha256: string;
  approvedAt: number;
  /** The release approver's signed deadline. The page adds none of its own. */
  expiresAt: number;
  commitment: Web2InstallationPlanCommitment;
  giveUpLive?: Web2UpgradeOwnerApprovalGiveUpLive;
}

interface Options {
  now?: () => number;
  client?: PublicClient;
  /** A review that this process has just loaded. */
  review?: Review;
  /** Pause before the chain is asked again, if its safe block is too old. */
  retryMs?: number;
}

const hex64 = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const GIVE_UP_CODES = new Set<string>([
  "web2_live_paid_capture_active",
  "web2_live_paid_replay_unsettled",
  "web2_live_capture_active",
]);
const SAFE_LIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const PAYMENT_STATES = new Set<string>(["none", "releasable", "spent", "unknown"]);
const BROADCAST_STATES = new Set<string>(["preparing", "live", "ended"]);

function parseGiveUpLive(value: unknown, code: string): Web2UpgradeGiveUpLive {
  const row = object(value);
  exact(row, [
    "id", "code", "paid", "state", "replayUntil", "storageFundingUntil", "paymentState", "consequences", "approvalNonce",
    ...(Object.hasOwn(row, "activeUpload") ? ["activeUpload"] : []),
  ]);
  insist(typeof row.id === "string" && SAFE_LIVE_ID.test(row.id), code, 409);
  insist(typeof row.code === "string" && GIVE_UP_CODES.has(row.code), code, 409);
  insist(typeof row.paid === "boolean" && row.paid === (row.code !== "web2_live_capture_active"), code, 409);
  insist(row.state === null || (typeof row.state === "string" && BROADCAST_STATES.has(row.state)), code, 409);
  insist(row.replayUntil === null || (typeof row.replayUntil === "string" && ISO_UTC.test(row.replayUntil)), code, 409);
  insist(row.storageFundingUntil === null, code, 409);
  insist(typeof row.paymentState === "string" && PAYMENT_STATES.has(row.paymentState), code, 409);
  insist(row.paid || row.paymentState === "none", code, 409);
  if (row.activeUpload !== undefined) insist(typeof row.activeUpload === "boolean", code, 409);
  insist(Array.isArray(row.consequences) && row.consequences.length > 0 && row.consequences.length <= 8 &&
    row.consequences.every((line) => typeof line === "string" && line.length > 0 && line.length <= 400 && !/[\p{Cc}\p{Cf}\ufffd]/u.test(line)) &&
    row.consequences.some((line) => (line as string).includes(row.id as string)), code, 409);
  insist(hex64(row.approvalNonce), code, 409);
  return row as unknown as Web2UpgradeGiveUpLive;
}

function giveUpLiveSummary(giveUp: Web2UpgradeGiveUpLive): Web2UpgradeOwnerApprovalGiveUpLive {
  const { approvalNonce, ...payload } = giveUp;
  return {
    id: giveUp.id,
    code: giveUp.code,
    consequenceSha256: canonicalDigest(payload),
    approvalNonce,
  };
}

export async function readApprovalConfiguration(path: string): Promise<Web2UpgradeApprovalConfiguration> {
  const row = object(await readPrivateJSON<unknown>(path));
  const code = "web2_upgrade_approval_configuration_invalid";
  const pin = Object.hasOwn(row, "shipmentSha256") ? "shipmentSha256" : "expectedTrustPublicKeySha256";
  exact(row, ["schema", "prepareFile", "prepareSha256", pin, "planDigest", "requestSha256", "reviewSha256", "directory", "frontPort", "innerPort",
    ...(Object.hasOwn(row, "ssh") ? ["ssh"] : []),
    ...(Object.hasOwn(row, "giveUpLive") ? ["giveUpLive"] : [])]);
  insist(row.schema === CONFIG && [row.prepareSha256, row[pin], row.planDigest, row.requestSha256, row.reviewSha256].every(hex64), code);
  for (const value of [row.prepareFile, row.directory])
    insist(typeof value === "string" && isAbsolute(value) && normalize(value) === value, code);
  for (const port of [row.frontPort, row.innerPort])
    insist(Number.isSafeInteger(port) && (port as number) > 1023 && (port as number) <= 65535, code);
  insist(row.frontPort !== row.innerPort, code);
  if (row.ssh !== undefined) {
    const ssh = object(row.ssh);
    exact(ssh, ["destination", "port"]);
    insist(typeof ssh.destination === "string" && Number.isSafeInteger(ssh.port), code);
  }
  if (row.giveUpLive !== undefined) parseGiveUpLive(row.giveUpLive, code);
  return row as unknown as Web2UpgradeApprovalConfiguration;
}

/** An installed release file, exactly as the signed release lists it. */
async function releaseFile(release: Web2BootstrapRelease, path: string, maxBytes: number, code: string): Promise<Buffer> {
  const full = join(release.root, path);
  insist(await realpath(full).catch(() => null) === full, code, 409);
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    insist(info.isFile() && info.size > 0 && info.size <= maxBytes, code, 409);
    const bytes = await file.readFile();
    insist(Object.hasOwn(release.files, path) && hash(bytes) === release.files[path], code, 409);
    return bytes;
  } finally { await file.close(); }
}

/** The new release's own words. A note left over from the installed release
 * says nothing about this one, so it counts as none. A note that the release
 * lists must be exactly the approved bytes. */
async function releaseNote(prior: Web2BootstrapRelease, next: Web2BootstrapRelease): Promise<string[] | null> {
  const expected = Object.hasOwn(next.files, RELEASE_NOTE) ? next.files[RELEASE_NOTE] : undefined;
  if (expected === undefined || expected === prior.files[RELEASE_NOTE]) return null;
  const code = "web2_upgrade_approval_note_invalid";
  const bytes = await releaseFile(next, RELEASE_NOTE, 4096, code);
  const lines = bytes.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean);
  // No control or direction characters: the text must read as it was reviewed.
  insist(lines.length > 0 && lines.length <= 6 &&
    lines.every((line) => line.length <= 240 && !/[\p{Cc}\p{Cf}\ufffd]/u.test(line)), code, 409);
  return lines;
}

interface InstalledFolders {
  wizardDirectory: string;
  controlDirectory: string;
  keyAuthenticationFile: string;
  managedInputsFile: string;
  keyAgent: { socket: string; web2SigningDirectory: string };
}

/** Folders of the installation, its keys, the new release, its builds, its
 * approval and its first review. The page must not write in or around them.
 * The successor issuer keeps its own folder apart from the same places. */
function protectedFolders(prepared: Web2UpgradePrepareConfiguration, prior: Web2RuntimeBindingPolicy, backend: InstalledFolders) {
  const { target, graph, ingress } = prior;
  return [
    dirname(prepared.serviceConfigurationFile), backend.wizardDirectory, backend.controlDirectory,
    dirname(backend.keyAuthenticationFile), dirname(backend.managedInputsFile), dirname(backend.keyAgent.socket), backend.keyAgent.web2SigningDirectory,
    prior.bindingDirectory, dirname(prior.currentAdmissionFile), prior.nativeRuntimeDirectory,
    ingress.dataDirectory, dirname(ingress.configurationFile), ...(prior.telegram?.enabled ? [prior.telegram.stateRoot] : []),
    graph.releaseRoot, ...Object.values(graph.stateRoots), target.stateRoot,
    target.maintenanceDirectory, target.resourceDirectory, target.outputDirectory, target.dockerConfig,
    ...target.containers.flatMap((row) => row.mounts.map((mount) => mount.source)),
    prepared.candidate.installedReleaseRoot, ...Object.values(prepared.candidate.extraStateRoots ?? {}), prepared.outputs.outputDirectory,
    ...releaseFolders(prepared),
  ];
}

async function requireSeparate(directory: string, folders: readonly string[]) {
  const overlaps = (a: string, b: string) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
  for (const folder of folders)
    insist(!overlaps(directory, folder) && !overlaps(directory, await realpath(folder).catch(() => folder)),
      "web2_upgrade_approval_directory_overlap", 409);
}

/** Prepare the same upgrade again with the installed verifier, as the successor
 * issuer does before it signs. Preparation writes only below its own output
 * folder, which is a temporary folder here and is removed in every outcome. */
async function prepareAgain(cfg: Web2UpgradeApprovalConfiguration, prepared: Web2UpgradePrepareConfiguration, now: () => number) {
  const output = prepared.outputs.outputDirectory;
  const temporary = await mkdtemp(join(cfg.directory, "check-"));
  try {
    await createJSON(temporary, "prepare", {
      ...prepared,
      ...(prepared.approval
        ? { approval: { ...prepared.approval, expectedTrustPublicKeySha256: cfg.expectedTrustPublicKeySha256 } }
        : {}),
      candidate: {
        ...prepared.candidate,
        signingAdmissionPaths: prepared.candidate.signingAdmissionPaths ?? {
          bootstrapFile: join(output, "signed-successor-bootstrap.json"),
          bindingPolicyFile: join(output, "signed-successor-policy.json"),
        },
      },
      outputs: { outputDirectory: join(temporary, "review") },
    });
    const fresh = await prepareWeb2UpgradeCandidate(join(temporary, "prepare.json"), { now });
    const request = await readPrivateBytes(fresh.outputPaths.signingRequestFile, MAX);
    const review = await readPrivateBytes(fresh.outputPaths.reviewDiffFile, MAX);
    insist(
      fresh.planDigest === cfg.planDigest && hash(request) === cfg.requestSha256 && hash(review) === cfg.reviewSha256,
      "web2_upgrade_approval_review_changed", 409);
    return JSON.parse(request.toString("utf8")) as Web2UpgradeSigningRequest;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

/** A later generation needs the record of the original native host. Without a
 * regular file there, the installed policy claims a history that this server
 * does not have. Every other read error is kept as it is. */
async function requireOriginalNative(path: string) {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  insist(info?.isFile(), "web2_prepare_prior_upgrade_lineage_missing", 409);
}

/** Everything the page shows and checks. It comes from signed records and from
 * preparing the upgrade again, never from a file that only repeats them. */
export async function loadUpgradeReview(cfg: Web2UpgradeApprovalConfiguration, now: () => number = Date.now) {
  const changed = "web2_upgrade_approval_review_changed";
  await privateDirectory(cfg.directory);
  // The records that carry authority must stay the same from here to the signature.
  const pins = new Map<string, string>();
  async function capture<T>(path: string, sha256?: string): Promise<T> {
    const bytes = await readPrivateBytes(path, MAX), digest = hash(bytes);
    insist(sha256 === undefined || digest === sha256, changed, 409);
    pins.set(path, digest);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as T;
  }
  const prepared = await capture<Web2UpgradePrepareConfiguration>(cfg.prepareFile, cfg.prepareSha256);
  insist(!Object.hasOwn(prepared, "signedInputs"), "web2_upgrade_approval_configuration_invalid", 409);
  await capture(join(prepared.outputs.outputDirectory, "signing-request.json"), cfg.requestSha256);
  await capture(join(prepared.outputs.outputDirectory, "review-diff.json"), cfg.reviewSha256);

  const service = prepared.serviceConfigurationFile;
  const boot = await capture<Web2LocalInstallationConfiguration>(service);
  await capture(boot.runtimeProfileFile);
  const backend = await capture<InstalledFolders & {
    bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>; rpcTransportUrl: string; signingOrigin: string; wizard: { policy: unknown };
  }>(join(dirname(service), "service-secrets/backend.json"));
  const priorRelease = verifyRecord(boot.release, boot.trust);
  const prior = verifyRecord(backend.bindingPolicy, boot.trust);
  const binding = prior.bindingDirectory;
  const original = verifyRecord(await capture<SignedRecord<Web2InstallPlan>>(join(binding, "web2-original.json")), boot.trust);
  await capture(prior.currentAdmissionFile);
  await capture(join(binding, "web2-launch.json"));
  const originalNative = join(binding, "web2-original-native.json"), upgraded = prior.generation > original.generation;
  if (upgraded) {
    await requireOriginalNative(originalNative);
    for (const name of ["web2-original-native", "web2-upgrade", "web2-upgrade-completed"]) await capture(join(binding, name + ".json"));
  }
  if (prepared.signingAdmissionsFile !== undefined) await capture(prepared.signingAdmissionsFile);
  await requireSeparate(cfg.directory, protectedFolders(prepared, prior, backend));

  // The release approver: a different key from the server's, pinned by the operator.
  // A shipped release has none. The operator pinned its digest instead.
  const reviewed = prepared.approval ? await (async ({ trustFile, recordFile }) => {
    const reviewerTrust = await capture<TrustAnchor>(trustFile);
    assertIndependentTrustAnchors(boot.trust, reviewerTrust);
    const keySha256 = canonicalPublicKeyIdentity(reviewerTrust);
    insist(keySha256 === cfg.expectedTrustPublicKeySha256, "web2_upgrade_approval_reviewer_key_mismatch", 409);
    return { keySha256, approval: verifyRecord(await capture<SignedRecord<Web2ApprovedReleaseRecord>>(recordFile), reviewerTrust) };
  })(prepared.approval) : null;
  insist(reviewed || (cfg.shipmentSha256 !== undefined && prepared.release!.shipmentSha256 === cfg.shipmentSha256),
    "web2_upgrade_approval_release_digest_mismatch", 409);
  const window = reviewed
    ? { from: reviewed.approval.issuedAt, until: reviewed.approval.restartDeadlineAt }
    : { from: prepared.candidate.issuedAt, until: prepared.release!.restartDeadlineAt };
  requireOpen({ window }, now());

  const request = await prepareAgain(cfg, prepared, now);
  const { successorPolicyBody: next, successorBootstrapBody: release, requiredSigners } = request;
  const controller = original.draft.configuration.controller;
  insist(
    (reviewed
      ? reviewed.approval.scope.installationId === prior.installationId && reviewed.approval.targetDigest === request.targetDigest &&
        reviewed.approval.migrationPlanSha256 === release.files["migration-plan.json"] &&
        requiredSigners.releaseApproval?.spkiSha256 === reviewed.keySha256
      : request.shipmentSha256 === cfg.shipmentSha256) &&
      requiredSigners.hostIssuer.spkiSha256 === canonicalPublicKeyIdentity(boot.trust) &&
      requiredSigners.controller.address.toLowerCase() === controller.toLowerCase() &&
      request.installationId === prior.installationId && next.generation === prior.generation + 1,
    "web2_upgrade_approval_reviewer_mismatch", 409);

  const { enrollment } = original.draft;
  const unsigned = unsignedInstallationPlanCommitment({
    enrollmentId: enrollment.enrollmentId, communityId: enrollment.communityId, installationId: enrollment.installationId,
    generation: prior.generation + 1, planId: original.planId, durableScope: prior.graph.durableScope,
    releaseArtifactDigest: release.artifactDigest as Hex, releaseSourceDigest: release.sourceDigest as Hex,
    targetDigest: web2TargetDigest(next.target, publicIngressFrom(next.ingress), next.nativeRuntimeDirectory),
    hostFingerprint: prior.hostFingerprint,
  });
  const data = installationPlanCommitmentTypedData(parseWeb2ProfileDocument(enrollment.profile), unsigned);
  insist(
    canonicalDigest(unsigned) === canonicalDigest(request.unsignedControllerCommitment) &&
      canonicalDigest(data) === canonicalDigest(request.controllerCommitmentTypedData),
    changed, 409);

  // Only a new name brings an admission. The policy signs the digest of its bytes.
  const page = prepared.candidate.ensMirrorAdmission && await readSignedWeb2EnsMirrorAdmission({
    admissionFile: prepared.candidate.ensMirrorAdmission.file, optional: false, expectedSha256: next.ensMirrorAdmissionSha256,
    trust: boot.trust, installationId: prior.installationId, canonicalOrigin: prior.origin });
  const plan = (from: Web2BootstrapRelease) => releaseFile(from, "migration-plan.json", MAX, "web2_upgrade_approval_database_plan_mismatch");
  const giveUp = cfg.giveUpLive === undefined ? undefined : parseGiveUpLive(cfg.giveUpLive, "web2_upgrade_approval_configuration_invalid");
  const giveUpSummary = giveUp === undefined ? undefined : giveUpLiveSummary(giveUp);
  const { details, ...description } = describeUpgrade({
    prior, next, priorRelease, nextRelease: release,
    priorMigrationPlan: await plan(priorRelease), nextMigrationPlan: await plan(release),
    ensName: page?.ensConfig.ens,
  });
  const view: Omit<Web2UpgradeApprovalView, "state"> = {
    schema: "pirate.web2-upgrade-approval-view/1",
    planDigest: cfg.planDigest,
    address: prior.origin,
    note: await releaseNote(priorRelease, release),
    ...description,
    changes: [
      ...(giveUp ? [{ label: "Live given up", text: `${giveUp.id} — ${giveUp.consequences[0]}` }] : []),
      ...description.changes,
    ],
    during: [
      ...(giveUp ? giveUp.consequences : []),
      "Your site goes offline while the new version is put in place.",
      ...(reviewed
        ? ["If this fails before the new version starts, the old version comes back.",
          "Once the new version has started, the upgrade can only be finished."]
        : ["If the new version does not pass its check, the old version and its data come back.",
          "Visitors can use the site again only after that check."]),
    ],
    ...(reviewed
      ? { reviewer: { releaseId: reviewed.approval.releaseId, keySha256: reviewed.keySha256 } }
      : { release: { version: release.sourceHead.slice(0, 12), digest: cfg.shipmentSha256! } }),
    approveBeforeMs: window.until,
    details: [
      ...(giveUp && giveUpSummary ? [
        { label: "Live given up", text: giveUp.id },
        { label: "Live consequence digest", text: giveUpSummary.consequenceSha256 },
      ] : []),
      { label: "Upgrade plan", text: cfg.planDigest },
      { label: "Commit", text: release.sourceHead },
      { label: reviewed ? "Release digest" : "Files digest", text: release.artifactDigest },
      { label: "Source digest", text: release.sourceDigest },
      { label: "Image digest", text: release.imageId },
      { label: "Server settings digest", text: request.targetDigest },
      { label: "Server", text: prior.hostFingerprint },
      ...(reviewed ? [{ label: "Release approver’s key", text: reviewed.keySha256 }] : []),
      ...details,
    ],
    signing: { origin: backend.signingOrigin, controller: controller.toLowerCase(), requestDigest: hashJson(data), data },
  };
  /** The same records, and no other work on the installation. It is quick, so
   * the owner does not wait for a full preparation after signing. */
  async function current() {
    if (upgraded) await requireOriginalNative(originalNative);
    for (const [path, digest] of pins) insist(hash(await readPrivateBytes(path, MAX)) === digest, changed, 409);
    await assertNoInProgressRenewalOrActivationRestart(binding, backend.wizardDirectory);
    await assertNoInProgressWeb2Upgrade(binding);
  }
  await current();
  return { view, unsigned, data, controller, rpcUrl: backend.rpcTransportUrl, release, current, window,
    maxSafeBlockAgeSeconds: parsePolicyDocument(backend.wizard.policy).maxSafeBlockAgeSeconds,
    prior: { installationId: prior.installationId, generation: prior.generation },
    giveUpLive: giveUpSummary };
}
type Review = Awaited<ReturnType<typeof loadUpgradeReview>>;

function requireOpen(review: { window: { from: number; until: number } }, now: number) {
  insist(now >= review.window.from, "web2_upgrade_approval_not_yet_valid", 409);
  insist(now < review.window.until, "web2_upgrade_approval_expired", 409);
}

/** The controller's signature, decided by the chain at a fresh safe block, as
 * `checkRegisteredInstallApproval` does. An unreachable or late chain is an
 * error and never an acceptance. The upgrade checks the signature again. */
async function requireOwnerSignature(review: Review, signature: Hex, now: number, client?: PublicClient) {
  const chain = client ?? createPublicClient({
    transport: http(review.rpcUrl, { retryCount: 2, timeout: 5_000, fetchOptions: { redirect: "error" } }), cacheTime: 0 });
  insist((await chain.getChainId()) === review.data.domain.chainId, "web2_upgrade_approval_wrong_chain", 409);
  const safe = await chain.getBlock({ blockTag: "safe" });
  const valid = await verifyAccountTypedData(chain, {
    address: review.controller as Address, data: review.data, signature, blockNumber: safe.number,
  });
  const block = await chain.getBlock({ blockNumber: safe.number }), seconds = BigInt(Math.floor(now / 1000));
  insist(
    block.hash === safe.hash && block.timestamp <= seconds && seconds - block.timestamp <= BigInt(review.maxSafeBlockAgeSeconds),
    CHAIN_LATE, 503);
  insist(valid, "web2_upgrade_approval_signature_invalid", 403);
}

async function savedApproval(cfg: Web2UpgradeApprovalConfiguration): Promise<unknown | null> {
  const path = join(cfg.directory, APPROVAL + ".json");
  try { await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  return readPrivateJSON<unknown>(path);
}

function checkEnvelope(value: unknown, cfg: Web2UpgradeApprovalConfiguration, review: Review): Web2UpgradeOwnerApproval {
  const row = object(value);
  const expectedGiveUp = review.giveUpLive;
  insist(Object.hasOwn(row, "giveUpLive") === (expectedGiveUp !== undefined), "web2_upgrade_approval_mismatch", 409);
  exact(row, [
    "schema", "installationId", "priorGeneration", "generation", "planDigest", "requestSha256", "approvedAt", "expiresAt", "commitment",
    ...(expectedGiveUp ? ["giveUpLive"] : []),
  ]);
  const commitment = parseInstallationPlanCommitment(row.commitment);
  const { schema: _schema, controllerSignature: _signature, ...fields } = commitment;
  insist(
    row.schema === ENVELOPE && row.installationId === review.prior.installationId &&
      row.priorGeneration === review.prior.generation && row.generation === review.prior.generation + 1 &&
      row.planDigest === cfg.planDigest && row.requestSha256 === cfg.requestSha256 &&
      Number.isSafeInteger(row.approvedAt) && row.expiresAt === review.window.until &&
      canonicalDigest(fields) === canonicalDigest(review.unsigned),
    "web2_upgrade_approval_mismatch", 409);
  if (expectedGiveUp !== undefined) {
    const actual = row.giveUpLive !== null && typeof row.giveUpLive === "object" && !Array.isArray(row.giveUpLive)
      ? row.giveUpLive as Record<string, unknown> : null;
    insist(
      actual !== null && Object.keys(actual).length === 4 &&
        actual.id === expectedGiveUp.id &&
        actual.code === expectedGiveUp.code &&
        actual.consequenceSha256 === expectedGiveUp.consequenceSha256 &&
        actual.approvalNonce === expectedGiveUp.approvalNonce,
      "web2_upgrade_approval_mismatch", 409);
  }
  return { ...row, commitment, ...(expectedGiveUp ? { giveUpLive: expectedGiveUp } : {}) } as Web2UpgradeOwnerApproval;
}

/** What the upgrade command calls. It returns the exact record that preparation
 * accepts as `controllerApprovalFile`, or refuses. There is no other outcome. */
export async function verifyOwnerUpgradeApproval(cfg: Web2UpgradeApprovalConfiguration, options: Options = {}) {
  const now = options.now ?? Date.now;
  const review = options.review ?? await loadUpgradeReview(cfg, now);
  requireOpen(review, now());
  const saved = await savedApproval(cfg);
  insist(saved !== null, "web2_upgrade_approval_missing", 409);
  const envelope = checkEnvelope(saved, cfg, review);
  // The safe block is sometimes a little too old. Nobody watches this command,
  // so wait up to ten minutes here. The owner's page does the same by itself.
  for (let left = 40; ; left--) {
    try {
      await requireOwnerSignature(review, envelope.commitment.controllerSignature, now(), options.client);
      break;
    } catch (error) {
      if (left === 0 || (error as Error).message !== CHAIN_LATE) throw error;
      await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 15_000));
      requireOpen(review, now());
    }
  }
  await review.current();
  requireOpen(review, now());
  return envelope;
}

export async function createUpgradeApproval(cfg: Web2UpgradeApprovalConfiguration, options: Options = {}) {
  const now = options.now ?? Date.now;
  const shown = options.review ?? await loadUpgradeReview(cfg, now);
  requireOpen(shown, now());
  const saved = await savedApproval(cfg);
  // Giving up a Live always requires a fresh owner approval on this page.
  if (shown.giveUpLive !== undefined) insist(saved === null, "web2_upgrade_approval_fresh_required", 409);
  // A saved approval ends the wait only if its signature is good.
  if (saved !== null)
    await requireOwnerSignature(shown, checkEnvelope(saved, cfg, shown).commitment.controllerSignature, now(), options.client);
  let approved = saved !== null, busy = false;
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  if (approved) finish();
  const snapshot = (): Web2UpgradeApprovalView => ({
    ...structuredClone(shown.view),
    state: approved ? "approved" : now() < shown.window.until ? "review" : "expired",
  });
  return {
    review: shown,
    done,
    snapshot,
    async approve(value: unknown) {
      const body = object(value);
      exact(body, ["planDigest", "requestDigest", "signature"]);
      insist(!busy, "web2_upgrade_approval_busy", 409);
      if (approved) return snapshot();
      busy = true;
      try {
        insist(body.planDigest === cfg.planDigest && body.requestDigest === shown.view.signing.requestDigest,
          "web2_upgrade_approval_review_changed", 409);
        requireOpen(shown, now());
        const commitment = parseInstallationPlanCommitment({
          schema: "pirate.web2-installation-plan-commitment/1", ...shown.unsigned, controllerSignature: body.signature });
        await requireOwnerSignature(shown, commitment.controllerSignature, now(), options.client);
        // The installation may have moved on since the page was opened.
        await shown.current();
        requireOpen(shown, now());
        const envelope: Web2UpgradeOwnerApproval = {
          schema: ENVELOPE, installationId: shown.prior.installationId, priorGeneration: shown.prior.generation,
          generation: shown.prior.generation + 1, planDigest: cfg.planDigest, requestSha256: cfg.requestSha256,
          approvedAt: now(), expiresAt: shown.window.until, commitment,
          ...(shown.giveUpLive ? { giveUpLive: shown.giveUpLive } : {}) };
        await replacePrivateFile(cfg.directory, APPROVAL + ".json", JSON.stringify(envelope) + "\n");
        approved = true;
        finish();
        return snapshot();
      } finally { busy = false; }
    },
  };
}

type SigningTransport = (url: string, init: RequestInit) => Promise<Response>;

/** The installed helper can predate the release that serves this page. Probe
 * only public opener metadata, before pairing. An outage is no evidence of an
 * old helper, and the server may not have the same connectivity as the owner. */
async function needsNumericOpener(origin: string, port: number, send: SigningTransport = fetch) {
  const url = new URL(origin);
  insist(url.protocol === "https:" && url.origin === origin, "web2_wallet_signing_origin_invalid");
  async function probe(host: string) {
    const opener = "http://" + host + ":" + port;
    const reply = await send(origin + "/operator-signing?openerOrigin=" + encodeURIComponent(opener), {
      method: "GET", redirect: "error", headers: { accept: "text/html" }, signal: AbortSignal.timeout(5_000),
    });
    await reply.body?.cancel();
    return reply;
  }
  try {
    const local = await probe("localhost");
    if (local.status !== 404 && local.status !== 403) return false;
    const numeric = await probe("127.0.0.1");
    return numeric.status === 200 && numeric.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/html";
  } catch {
    return false;
  }
}

/** On two spare loopback ports, because the live service still holds the Wizard's. */
export async function serveUpgradeApproval(cfg: Web2UpgradeApprovalConfiguration, options: Options & {
  dist?: string; clock?: PairedOperatorClock; signingTransport?: SigningTransport;
} = {}) {
  const clock = options.clock ?? defaultPairedOperatorClock;
  const approval = await createUpgradeApproval(cfg, { ...options, now: options.now ?? clock.now });
  const page = await servePairedPage({
    installationId: approval.review.prior.installationId, setup: "web2-upgrade", directory: cfg.directory,
    dist: options.dist ?? join(approval.review.release.root, "wizard"), frontPort: cfg.frontPort, innerPort: cfg.innerPort,
    numericOpener: await needsNumericOpener(approval.review.view.signing.origin, cfg.frontPort, options.signingTransport),
    ssh: cfg.ssh, clock, integrations: (authorizeUpgrade) => ({ upgrade: approval, authorizeUpgrade }),
  });
  return { ...page, done: approval.done };
}
