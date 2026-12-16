import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { isAbsolute, join } from "node:path";
import {
  createOriginMirrorAdmissionVerifier,
  createWeb2EnsMirrorSetup,
  mergePreservedMirrors,
  parseCheckedListenerReceipt,
  validateEnsMirrorConfig,
  type CheckedListenerReceipt,
  type EnsListenerProvider,
  type EnsMirrorRenewalSchedulerOptions,
  type Web2EnsMirrorConfig,
  type Web2EnsMirrorSetup,
} from "../../apps/community-wizard/server/web2-ens-mirror.ts";
import { exact, insist, object, text } from "../../packages/community/common.ts";
import { httpsOrigin } from "../../packages/community/manifest-core.ts";
import { privateDirectory, privateFile, type OperationLease } from "./backend-state.ts";
import type { CommunityMediaStorage } from "./community-media-storage.ts";
import {
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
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
  receipt: CheckedListenerReceipt;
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
  const receipt = parseCheckedListenerReceipt(row.receipt);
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
  return {
    schema: "pirate.web2-ens-mirror-admission/1",
    installationId,
    canonicalOrigin,
    receipt,
    carFile,
    ensConfig,
  };
}

export async function readSignedWeb2EnsMirrorAdmission(input: {
  admissionFile: string;
  optional: boolean;
  trust: TrustAnchor;
  installationId: string;
  canonicalOrigin: string;
}): Promise<Web2EnsMirrorAdmission | null> {
  let signed: SignedRecord<unknown>;
  try {
    signed = await readPrivateJSON<SignedRecord<unknown>>(
      input.admissionFile,
      MAX_ADMISSION_BYTES,
    );
  } catch (error) {
    if (input.optional && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const verified = verifyRecord(signed, input.trust);
  return validateWeb2EnsMirrorAdmission(verified, {
    installationId: input.installationId,
    canonicalOrigin: input.canonicalOrigin,
  });
}

/** Reviewed release-binding consumer for COMMUNITY_MIRRORS_JSON. Preserves all
 * existing mirrors from priorPolicy.graph (and any active runtime mirrors if
 * supplied) and appends the checked immutable rootCid through
 * deriveWeb2SuccessorInputs without mutating signed releases. */
export function deriveWeb2EnsMirrorSuccessorInputs(
  baseInputs: Omit<Parameters<typeof deriveWeb2SuccessorInputs>[0], "mirrors">,
  admission: Web2EnsMirrorAdmission,
  activeMirrors: readonly string[] = [],
) {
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
  return deriveWeb2SuccessorInputs({
    ...baseInputs,
    mirrors,
  });
}

function createCanonicalClientBootstrapTransport(input: {
  expectedOrigin: string;
  ingress: { port: number; caFile: string };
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
    const ca = await readFile(input.ingress.caFile);
    return new Promise<Response>((resolve, reject) => {
      const call = httpsRequest(
        {
          hostname: "127.0.0.1",
          port: input.ingress.port,
          servername: url.hostname,
          ca,
          agent: false,
          method: "GET",
          path: url.pathname,
          headers: {
            accept: "application/json",
            host: url.host,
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

export async function openProductionWeb2EnsMirror(input: {
  wizardDirectory: string;
  admissionFile?: string;
  trust: TrustAnchor;
  installationId: string;
  bindingPolicy: Web2RuntimeBindingPolicy;
  canonicalIngress: { port: number; caFile: string };
  lease: OperationLease;
  mediaStorage: CommunityMediaStorage;
  provider?: EnsListenerProvider;
  fetcher?: typeof fetch;
  clientBootstrapTransport?: (request: Request) => Promise<Response>;
  clock?: () => number;
  renewal?: EnsMirrorRenewalSchedulerOptions;
}): Promise<Web2EnsMirrorSetup | undefined> {
  await input.lease.assertHeld();
  const explicit = input.admissionFile !== undefined;
  const admissionFile =
    input.admissionFile ??
    join(input.wizardDirectory, DEFAULT_ENS_MIRROR_ADMISSION_FILENAME);
  const admission = await readSignedWeb2EnsMirrorAdmission({
    admissionFile,
    optional: !explicit,
    trust: input.trust,
    installationId: input.installationId,
    canonicalOrigin: input.bindingPolicy.origin,
  });
  if (!admission) return undefined;

  const stateDirectory = join(input.wizardDirectory, "ens-mirror");
  await privateDirectory(input.wizardDirectory);
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  await privateDirectory(stateDirectory);

  const clientTransport =
    input.clientBootstrapTransport ??
    createCanonicalClientBootstrapTransport({
      expectedOrigin: input.bindingPolicy.origin,
      ingress: input.canonicalIngress,
    });

  const mirrorAdmission = createOriginMirrorAdmissionVerifier({
    transport: clientTransport,
    readConfiguredMirrors: async () =>
      extractConfiguredMirrors(input.bindingPolicy.graph),
  });

  return createWeb2EnsMirrorSetup({
    directory: stateDirectory,
    lease: input.lease,
    mediaStorage: input.mediaStorage,
    checkedListener: {
      receipt: admission.receipt,
      async loadCar() {
        await input.lease.assertHeld();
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
      },
    },
    ensConfig: admission.ensConfig,
    mirrorAdmission,
    async verifyAdmission() {
      const current = await readSignedWeb2EnsMirrorAdmission({
        admissionFile,
        optional: false,
        trust: input.trust,
        installationId: input.installationId,
        canonicalOrigin: input.bindingPolicy.origin,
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
          current.ensConfig.allowCreate === admission.ensConfig.allowCreate,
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
  mediaStorage: CommunityMediaStorage,
  options: CommunityPackageEnsMirror,
) {
  const policy = verifyRecord(binding.policy, binding.trust);
  insist(
    binding.lease.installationId === policy.installationId,
    "web2_ens_mirror_admission_pin_mismatch",
    403,
  );
  const setup = await openProductionWeb2EnsMirror({
    wizardDirectory,
    ...(options.admissionFile ? { admissionFile: options.admissionFile } : {}),
    trust: binding.trust,
    installationId: policy.installationId,
    bindingPolicy: policy,
    canonicalIngress: options.canonicalIngress,
    lease: binding.lease,
    mediaStorage,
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
