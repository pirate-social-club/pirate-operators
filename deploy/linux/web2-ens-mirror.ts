import { createHash } from "node:crypto";
import { lstat, mkdir, opendir, readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  createOriginMirrorAdmissionVerifier,
  createWeb2EnsMirrorSetup,
  mergePreservedMirrors,
  validateEnsMirrorConfig,
  type EnsListenerProvider,
  type EnsMirrorRenewalSchedulerOptions,
  type Web2EnsMirrorConfig,
  type Web2EnsMirrorInputs,
  type Web2EnsMirrorSetup,
} from "../../apps/community-wizard/server/web2-ens-mirror.ts";
import { parseCheckedPageReceipt } from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { CommunityError, exact, insist, object, text } from "../../packages/community/common.ts";
import { httpsOrigin } from "../../packages/community/manifest-core.ts";
import { hash, privateDirectory, privateFile, type OperationLease } from "./backend-state.ts";
import type { CommunityMediaStorage } from "./community-media-storage.ts";
import { filebaseIpnsCredential } from "./filebase-ipns-credential.ts";
import {
  readPrivateBytes,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import { primaryAdmission, primaryCa } from "./primary-admission.ts";
import { policyPrimary } from "./shared-ingress.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import type {
  Web2RuntimeBindingInputs,
  Web2RuntimeBindingPolicy,
} from "./web2-runtime-binding.ts";
import {
  deriveWeb2SuccessorInputs,
  extractConfiguredMirrors,
} from "./web2-state-preserving-upgrade.ts";

/** Host-signed admission for optional additive ENS listener mirroring on an
 * authenticated ordinary Web2 installation. Unsigned or unverified receipts
 * never authorize mirror publication or release binding admission. */
export interface Web2EnsMirrorAdmission {
  schema: "pirate.web2-ens-mirror-admission/1";
  installationId: string;
  canonicalOrigin: string;
  receipt: ReturnType<typeof parseCheckedPageReceipt>;
  carFile: string;
  ensConfig: Web2EnsMirrorConfig;
}

const MAX_ADMISSION_BYTES = 131_072;
const MAX_CAR_BYTES = 64 * 1024 * 1024;
const MAX_CLIENT_BOOTSTRAP_BYTES = 65_536;
const CLIENT_BOOTSTRAP_TIMEOUT_MS = 15_000;
export const DEFAULT_ENS_MIRROR_ADMISSION_FILENAME =
  "web2-ens-mirror-admission.json";

export function validateWeb2EnsMirrorAdmission(
  raw: unknown,
  pins: { installationId: string; canonicalOrigin: string },
): Web2EnsMirrorAdmission {
  const row = object(raw);
  exact(row, [
    "schema",
    "installationId",
    "canonicalOrigin",
    "receipt",
    "carFile",
    "ensConfig",
  ]);
  insist(
    row.schema === "pirate.web2-ens-mirror-admission/1",
    "web2_ens_mirror_admission_invalid",
    409,
  );
  const installationId = text(row.installationId, 256);
  const canonicalOrigin = httpsOrigin(row.canonicalOrigin);
  insist(
    installationId === pins.installationId &&
      canonicalOrigin === httpsOrigin(pins.canonicalOrigin),
    "web2_ens_mirror_admission_pin_mismatch",
    409,
  );
  const receipt = parseCheckedPageReceipt(row.receipt);
  insist(
    receipt.canonicalOrigin === canonicalOrigin,
    "web2_ens_mirror_admission_pin_mismatch",
    409,
  );
  const carFile = text(row.carFile, 1024);
  insist(
    isAbsolute(carFile) && !/[\x00-\x1f\x7f]/.test(carFile),
    "web2_ens_mirror_car_path_invalid",
    409,
  );
  const ensConfig = validateEnsMirrorConfig(row.ensConfig);
  if (receipt.schema === "pirate.member-offline-check/1")
    insist(receipt.member.installationId === installationId && receipt.member.ens === ensConfig.ens,
      "web2_ens_mirror_admission_pin_mismatch", 409);
  return {
    schema: "pirate.web2-ens-mirror-admission/1",
    installationId,
    canonicalOrigin,
    receipt,
    carFile,
    ensConfig,
  };
}

/** The private archive that an admission names, with the bytes it was checked
 * for. Setup reads it before the host signs, and publication reads it again. */
export async function readAdmittedCar(
  admission: Pick<Web2EnsMirrorAdmission, "carFile" | "receipt">,
): Promise<Uint8Array> {
  const handle = await privateFile(admission.carFile, MAX_CAR_BYTES);
  try {
    const bytes = await handle.readFile();
    const digest = createHash("sha256").update(bytes).digest("hex");
    insist(
      digest === admission.receipt.carSha256,
      "ens_mirror_car_digest_mismatch",
      409,
    );
    return new Uint8Array(bytes);
  } finally {
    await handle.close();
  }
}

export async function readSignedWeb2EnsMirrorAdmission(input: {
  admissionFile: string;
  optional: boolean;
  trust: TrustAnchor;
  installationId: string;
  canonicalOrigin: string;
  /** SHA-256 of the exact file bytes that the host's signed policy names. */
  expectedSha256?: string;
}): Promise<Web2EnsMirrorAdmission | null> {
  let bytes: Buffer;
  try {
    bytes = await readPrivateBytes(input.admissionFile, MAX_ADMISSION_BYTES);
  } catch (error) {
    if (input.optional && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  // A valid record that this host signed for another purpose is still refused.
  insist(
    input.expectedSha256 === undefined || hash(bytes) === input.expectedSha256,
    "web2_ens_mirror_admission_digest_mismatch",
    409,
  );
  let signed: SignedRecord<unknown>;
  try {
    signed = JSON.parse(bytes.toString("utf8")) as SignedRecord<unknown>;
  } catch {
    throw new CommunityError("web2_ens_mirror_admission_unreadable", 409);
  }
  const verified = verifyRecord(signed, input.trust);
  return validateWeb2EnsMirrorAdmission(verified, {
    installationId: input.installationId,
    canonicalOrigin: input.canonicalOrigin,
  });
}

/** A cancelled proposal can replace the signed reference to the last
 * switch's source. A retained path only locates bytes to check against the
 * original pin. The caller verifies the signed admission and archive again. */
export async function findRetainedEnsAdmission(installedFile: string, reference: string, matchesPin: (sha256: string) => boolean) {
  const invalid = "ens_mirror_verify_published_admission";
  const generated = /\/ens\/[0-9a-f]{16}\/admission\.json$/;
  async function candidate(file: string) {
    const bytes = await readPrivateBytes(file, MAX_ADMISSION_BYTES).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!bytes) return;
    const sha256 = hash(bytes);
    if (matchesPin(sha256)) return { file, sha256 };
  }
  const saved = await readPrivateJSON<unknown>(reference, 8192).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (saved !== undefined) {
    insist(typeof saved === "string" && isAbsolute(saved) && saved.length <= 1024, invalid, 409);
    if (generated.test(saved)) {
      await privateDirectory(dirname(dirname(saved)));
      await privateDirectory(dirname(saved));
    }
    const found = await candidate(saved);
    insist(found, invalid, 409);
    return found;
  }

  // Older installations have no reference. Check only the generated layout
  // and the documented manual admission alongside it.
  const root = dirname(dirname(installedFile));
  insist(isAbsolute(root) && generated.test(installedFile), invalid, 409);
  await privateDirectory(root);
  for await (const entry of await opendir(root)) {
    if (!entry.isDirectory() || !/^[0-9a-f]{16}$/.test(entry.name)) continue;
    const directory = join(root, entry.name);
    await privateDirectory(directory);
    const found = await candidate(join(directory, "admission.json"));
    if (found) return found;
  }
  const flat = await candidate(join(root, "admission.json"));
  insist(flat, invalid, 409);
  return flat;
}

/** Reviewed release-binding consumer for COMMUNITY_MIRRORS_JSON. Preserves all
 * existing mirrors from priorPolicy.graph (and any active runtime mirrors if
 * supplied) and appends the checked immutable rootCid through
 * deriveWeb2SuccessorInputs without mutating signed releases. A prior policy
 * that names its admission file needs the digest of the new file, because the
 * inherited one would switch the mirror off. */
export function deriveWeb2EnsMirrorSuccessorInputs(
  baseInputs: Omit<Parameters<typeof deriveWeb2SuccessorInputs>[0], "mirrors">,
  admission: Web2EnsMirrorAdmission,
  activeMirrors: readonly string[] = [],
  admissionSha256?: string,
) {
  insist(
    admissionSha256 === undefined
      ? baseInputs.priorPolicy.ensMirrorAdmissionSha256 === undefined
      : /^[a-f0-9]{64}$/.test(admissionSha256),
    "web2_ens_mirror_admission_digest_required",
    409,
  );
  const verified = validateWeb2EnsMirrorAdmission(admission, {
    installationId: baseInputs.priorPolicy.installationId,
    canonicalOrigin: baseInputs.priorPolicy.origin,
  });
  insist(
    baseInputs.priorPolicy.graph.installationId === verified.installationId &&
      baseInputs.originalPlan.installationId === verified.installationId &&
      verified.receipt.canonicalOrigin === baseInputs.originalPlan.draft.origin &&
      verified.receipt.expectedCommunityId.toLowerCase() ===
        baseInputs.originalPlan.draft.enrollment.communityId.toLowerCase(),
    "web2_ens_mirror_admission_pin_mismatch",
    409,
  );
  const existingMirrors = extractConfiguredMirrors(baseInputs.priorPolicy.graph);
  const mirrors = mergePreservedMirrors(
    [existingMirrors, activeMirrors],
    verified.receipt.rootCid,
  );
  const derived = deriveWeb2SuccessorInputs({
    ...baseInputs,
    mirrors,
  });
  if (admissionSha256 !== undefined)
    derived.successorPolicyBody.ensMirrorAdmissionSha256 = admissionSha256;
  return derived;
}

function createCanonicalClientBootstrapTransport(input: {
  expectedOrigin: string;
  port: number;
  readCa(): Promise<Buffer>;
}): (request: Request) => Promise<Response> {
  const expectedOrigin = httpsOrigin(input.expectedOrigin);
  return async (request: Request) => {
    const url = new URL(request.url);
    insist(
      request.method === "GET" &&
        url.origin === expectedOrigin &&
        url.pathname === "/.well-known/pirate-client.json",
      "web2_ens_mirror_readback_url_invalid",
      400,
    );
    const ca = await input.readCa();
    return new Promise<Response>((resolve, reject) => {
      const call = httpsRequest(
        {
          hostname: "127.0.0.1",
          port: input.port,
          servername: url.hostname,
          ca,
          agent: false,
          method: "GET",
          path: url.pathname,
          headers: {
            accept: "application/json",
            host: url.host,
            "x-pirate-ens-mirror": "1",
          },
        },
        (reply) => {
          const parts: Buffer[] = [];
          let total = 0;
          reply.on("error", reject);
          reply.on("data", (chunk: Buffer) => {
            total += chunk.byteLength;
            if (total > MAX_CLIENT_BOOTSTRAP_BYTES) {
              call.destroy(new Error("canonical_readback_body_too_large"));
              return;
            }
            parts.push(chunk);
          });
          reply.on("end", () => {
            const headers = new Headers();
            for (const [name, value] of Object.entries(reply.headers)) {
              if (value !== undefined) {
                headers.set(name, Array.isArray(value) ? value.join(",") : value);
              }
            }
            resolve(
              new Response(new Uint8Array(Buffer.concat(parts)), {
                status: reply.statusCode!,
                headers,
              }),
            );
          });
        },
      );
      call.setTimeout(CLIENT_BOOTSTRAP_TIMEOUT_MS, () =>
        call.destroy(new Error("canonical_readback_timeout")),
      );
      call.on("error", reject);
      call.end();
    });
  };
}

type MirrorBinding =
  | { signedPolicy: SignedRecord<Web2RuntimeBindingPolicy> }
  | { bindingPolicy: Web2RuntimeBindingPolicy };

export async function openProductionWeb2EnsMirror(input: MirrorBinding & {
  wizardDirectory: string;
  admissionFile?: string;
  trust: TrustAnchor;
  installationId: string;
  canonicalIngress: { port: number; caFile: string };
  lease: OperationLease;
  /** The key from "Connect storage". A projected token file outranks it. */
  mediaStorage?: Pick<CommunityMediaStorage, "status" | "useToken">;
  provider?: EnsListenerProvider;
  fetcher?: typeof fetch;
  clientBootstrapTransport?: (request: Request) => Promise<Response>;
  clock?: () => number;
  renewal?: EnsMirrorRenewalSchedulerOptions;
}): Promise<Web2EnsMirrorSetup | undefined> {
  await input.lease.assertHeld();
  const bindingPolicy = "signedPolicy" in input
    ? verifyRecord(input.signedPolicy, input.trust) : input.bindingPolicy;
  // The signed policy outranks the unsigned path. Removing the path does not
  // make a named admission optional.
  const expectedSha256 = bindingPolicy.ensMirrorAdmissionSha256;
  const explicit =
    input.admissionFile !== undefined || expectedSha256 !== undefined;
  const admissionFile =
    input.admissionFile ??
    join(input.wizardDirectory, DEFAULT_ENS_MIRROR_ADMISSION_FILENAME);
  const admission = await readSignedWeb2EnsMirrorAdmission({
    admissionFile,
    optional: !explicit,
    expectedSha256,
    trust: input.trust,
    installationId: input.installationId,
    canonicalOrigin: bindingPolicy.origin,
  });
  if (!admission) return undefined;
  if (admission.receipt.schema === "pirate.member-offline-check/1") {
    requireMemberRoot(bindingPolicy, admission.receipt.rootCid);
  }

  // Only an admission that fixes the name can establish a publication pin.
  // Older admissions with a Wizard-selected name keep their single-page path.
  const next = admission.ensConfig;
  const named = next.ens !== undefined;
  const returned = join(dirname(input.wizardDirectory), "returned");
  async function priorSite() {
    const placed = await lstat(returned).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!placed) return;
    const prior = await readPrivateJSON<{ bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>; ensMirrorAdmissionFile?: string }>(
      join(returned, "state/service/service-secrets/backend.json"), 16 * 1024 ** 2);
    const policy = verifyRecord(prior.bindingPolicy, input.trust);
    if (policy.ensMirrorAdmissionSha256 || prior.ensMirrorAdmissionFile)
      return { policy, configured: prior.ensMirrorAdmissionFile, trust: input.trust };
  }
  const listenerPolicies: Web2EnsMirrorInputs["listenerPolicies"] = named && "signedPolicy" in input ? {
    trust: input.trust,
    installed: { policy: input.signedPolicy, admissionFile },
    async hadAdmission() { return !!await priorSite(); },
    async verifyFirst(saved) {
      const prior = await priorSite();
      if (!prior) return;
      const { copiedEnsAdmission } = await import("./community-return-names.ts");
      const original = (await copiedEnsAdmission(returned, prior))?.ensConfig;
      // An empty journal cannot turn a creation policy into authority over
      // an existing key. Recovery needs an independently configured identity.
      const existing = next.expectedIpns && (original?.expectedIpns === next.expectedIpns ||
        (original?.allowCreate && !original.expectedIpns && (saved.recovery || saved.createdIpns === next.expectedIpns)));
      insist(original && prior.policy.installationId === bindingPolicy.installationId &&
        prior.policy.origin === bindingPolicy.origin && prior.policy.graph.durableScope === bindingPolicy.graph.durableScope &&
        isDeepStrictEqual(prior.policy.publisherCustody, bindingPolicy.publisherCustody) &&
        (existing || (!next.expectedIpns && !saved.recovery && original.allowCreate)) &&
        isDeepStrictEqual(next, { ...original, ...(existing ? { allowCreate: false, expectedIpns: next.expectedIpns } : {}) }),
        "ens_mirror_verify_published_admission", 409);
    },
    async readReturned() {
      const { returnedEnsSource } = await import("./community-return-names.ts");
      return returnedEnsSource(dirname(input.wizardDirectory), input.trust, bindingPolicy, admissionFile);
    },
  } : undefined;

  const stateDirectory = join(input.wizardDirectory, "ens-mirror");
  await privateDirectory(input.wizardDirectory);
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  await privateDirectory(stateDirectory);

  const { expectedCommunityId } = admission.receipt;
  const clientTransport =
    input.clientBootstrapTransport ??
    createCanonicalClientBootstrapTransport({
      expectedOrigin: bindingPolicy.origin,
      port: input.canonicalIngress.port,
      async readCa() {
        const { ingress, installationId, bindingDirectory } = bindingPolicy;
        if (ingress?.tls?.kind !== "hns-primary") return readFile(input.canonicalIngress.caFile);

        // The primary permits loopback client probes even while closed.
        // Recheck approval against the installed identity before every read.
        insist("signedPolicy" in input && policyPrimary(bindingPolicy) &&
          installationId === input.installationId && ingress.httpsPort === input.canonicalIngress.port &&
          ingress.tls.placement?.hostFingerprint === bindingPolicy.hostFingerprint,
          "hns_primary_binding_changed", 409);
        const plan = verifyRecord(await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
          join(bindingDirectory, "web2-original.json")), input.trust);
        const { draft } = plan;
        insist(plan.schema === "pirate.linux-web2-install-plan/1" && plan.installationId === installationId &&
          draft.origin === bindingPolicy.origin && draft.enrollment.communityId === expectedCommunityId,
          "hns_primary_binding_changed", 409);
        const refusal = await primaryAdmission(ingress, { communityId: draft.enrollment.communityId,
          installationId: draft.configuration.installationId, enrollmentId: draft.enrollment.enrollmentId }, true);
        if (refusal) throw new CommunityError(refusal, 409);
        const ca = await primaryCa(ingress);
        insist(ca, "hns_primary_trust_unavailable", 409);
        return ca;
      },
    });

  const mirrorAdmission = createOriginMirrorAdmissionVerifier({
    transport: clientTransport,
    readConfiguredMirrors: async () =>
      extractConfiguredMirrors(bindingPolicy.graph),
  });

  return createWeb2EnsMirrorSetup({
    directory: stateDirectory,
    listenerPolicies,
    lease: input.lease,
    ipnsCredential: filebaseIpnsCredential(stateDirectory, input.lease, input.mediaStorage),
    checkedListener: {
      receipt: admission.receipt,
      async checkArchive() {
        await input.lease.assertHeld();
        const handle = await privateFile(admission.carFile, MAX_CAR_BYTES);
        await handle.close();
      },
      async loadCar() {
        await input.lease.assertHeld();
        return readAdmittedCar(admission);
      },
    },
    ensConfig: admission.ensConfig,
    mirrorAdmission,
    onEmptyState: () => reportEnsMirror("info", "ens_mirror_state_created",
      "web2_ens_mirror_original_missing", "confirm_publication_in_wizard"),
    async verifyAdmission() {
      insist(!named || listenerPolicies, "ens_mirror_verify_published_admission", 409);
      const current = await readSignedWeb2EnsMirrorAdmission({
        admissionFile,
        optional: false,
        expectedSha256,
        trust: input.trust,
        installationId: input.installationId,
        canonicalOrigin: bindingPolicy.origin,
      });
      insist(
        current !== null &&
          current.receipt.canonicalOrigin === admission.receipt.canonicalOrigin &&
          current.receipt.expectedCommunityId.toLowerCase() ===
            admission.receipt.expectedCommunityId.toLowerCase() &&
          current.receipt.rootCid === admission.receipt.rootCid &&
          current.receipt.carSha256 === admission.receipt.carSha256 &&
          current.receipt.sourceCommit === admission.receipt.sourceCommit &&
          current.receipt.releaseManifestSha256 ===
            admission.receipt.releaseManifestSha256 &&
          current.carFile === admission.carFile &&
          current.ensConfig.rpcUrl === admission.ensConfig.rpcUrl &&
          current.ensConfig.keyLabel === admission.ensConfig.keyLabel &&
          current.ensConfig.expectedIpns === admission.ensConfig.expectedIpns &&
          current.ensConfig.allowCreate === admission.ensConfig.allowCreate &&
          current.ensConfig.ens === admission.ensConfig.ens,
        "web2_ens_mirror_admission_pin_mismatch",
        409,
      );
    },
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.fetcher ? { fetcher: input.fetcher } : {}),
    ...(input.clock ? { clock: input.clock } : {}),
    ...(input.renewal ? { renewal: input.renewal } : {}),
  });
}

function requireMemberRoot(policy: Web2RuntimeBindingPolicy, rootCid: string) {
  insist(policy.ensMirrorAdmissionSha256 && extractConfiguredMirrors(policy.graph).includes(rootCid),
    "web2_ens_mirror_admission_pin_mismatch", 409);
}

/** A verified binding can still identify the installed page when the
 * publication journal cannot be opened. This reader has no publisher. */
export async function readMemberPageForRecovery(input: {
  bindingPolicy: Web2RuntimeBindingPolicy;
  trust: TrustAnchor;
  lease: OperationLease;
  wizardDirectory: string;
  admissionFile?: string;
}) {
  await input.lease.assertHeld();
  const policy = input.bindingPolicy;
  const admission = await readSignedWeb2EnsMirrorAdmission({
    admissionFile: input.admissionFile ?? join(input.wizardDirectory, DEFAULT_ENS_MIRROR_ADMISSION_FILENAME),
    optional: false,
    expectedSha256: policy.ensMirrorAdmissionSha256,
    trust: input.trust,
    installationId: policy.installationId,
    canonicalOrigin: policy.origin,
  });
  insist(admission?.receipt.schema === "pirate.member-offline-check/1", "named_member_page_required", 409);
  requireMemberRoot(policy, admission.receipt.rootCid);
  await readAdmittedCar(admission);
  return admission.receipt.member;
}

/** One line for the service journal. A fault's text can contain a path, so only
 * a fixed code is reported. */
function reportEnsMirror(level: string, event: string, reason: string, action: string) {
  process.stderr.write(JSON.stringify({ level, event, reason, action }) + "\n");
}

function ensMirrorFaultReason(error: unknown): string {
  const { message, code } = error as { message?: unknown; code?: unknown };
  // Assertion messages carry extra lines after their code.
  const named = typeof message === "string"
    ? /^[a-z][a-z0-9]*_[a-z0-9_]+(?=[:\s]|$)/.exec(message)?.[0] : undefined;
  return named ?? (typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code)
    ? code : "ens_mirror_unavailable");
}

/** The mirror is additive. A fault in its admission or its own state switches
 * only the mirror off: nothing is published, and the site still starts. A lost
 * lease is not such a fault, so it still stops the caller. */
export async function openWeb2EnsMirrorOrDisable(
  input: Parameters<typeof openProductionWeb2EnsMirror>[0],
): Promise<Web2EnsMirrorSetup | undefined> {
  let setup: Web2EnsMirrorSetup | undefined;
  try {
    setup = await openProductionWeb2EnsMirror(input);
  } catch (error) {
    await input.lease.assertHeld();
    const reason = ensMirrorFaultReason(error);
    reportEnsMirror("error", "ens_mirror_disabled", reason, "continue_without_ens_mirror");
    // Kept for the host inspection. The mirror never stops the site, so a
    // record that cannot be written is left to the journal line above.
    await input.lease.record("ens-mirror-disabled", { reason }).catch(() => input.lease.assertHeld());
    return undefined;
  }
  // An inspector that may not look into this process needs a positive record.
  // Without it the inspection says unknown, never enabled.
  if (setup) await input.lease.record("ens-mirror-enabled", {}).catch(() => input.lease.assertHeld());
  return setup;
}

export interface CommunityPackageEnsMirror {
  admissionFile?: string;
  canonicalIngress: { port: number; caFile: string };
  provider?: EnsListenerProvider;
  fetcher?: typeof fetch;
  clientBootstrapTransport?: (request: Request) => Promise<Response>;
  clock?: () => number;
  renewal?: EnsMirrorRenewalSchedulerOptions;
}

/** Opens the host-owned ENS mirror state and unattended IPNS renewal controller
 * for an ordinary Web2 installation. Caller starts renewal only after the live
 * runtime has resumed, and closes/drains it before storage or lease disposal. */
export async function openInstalledCommunityEnsMirror(
  wizardDirectory: string,
  binding: Pick<Web2RuntimeBindingInputs, "policy" | "trust" | "lease">,
  options: CommunityPackageEnsMirror,
  mediaStorage?: Pick<CommunityMediaStorage, "status" | "useToken">,
) {
  const policy = verifyRecord(binding.policy, binding.trust);
  insist(
    binding.lease.installationId === policy.installationId,
    "web2_ens_mirror_admission_pin_mismatch",
    403,
  );
  const setup = await openWeb2EnsMirrorOrDisable({
    wizardDirectory,
    ...(options.admissionFile ? { admissionFile: options.admissionFile } : {}),
    trust: binding.trust,
    installationId: policy.installationId,
    signedPolicy: binding.policy,
    canonicalIngress: options.canonicalIngress,
    lease: binding.lease,
    ...(mediaStorage ? { mediaStorage } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    ...(options.clientBootstrapTransport
      ? { clientBootstrapTransport: options.clientBootstrapTransport }
      : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.renewal ? { renewal: options.renewal } : {}),
  });
  if (!setup) return undefined;
  return {
    setup,
    start() {
      setup.startRenewal();
    },
    async close() {
      await setup.stopRenewal();
    },
  };
}
