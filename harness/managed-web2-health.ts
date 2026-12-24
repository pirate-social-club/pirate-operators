import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Hex } from "viem";
import {
  bytes32,
  canonical,
  CommunityError,
  insist,
  object,
} from "../packages/community/common.ts";
import {
  ManagedPublishingJournal,
  provisionManagedPublishingInputs,
  type EarlySupersessionHostFence,
} from "../packages/release/managed-publishing-admission.ts";
import { provisionSharedRecognitionInputs } from "../services/shared-recognition-configuration.ts";
import {
  loadManagedWeb2Package,
  type LoadedManagedWeb2Package,
} from "./managed-web2-operations.ts";

export type ManagedHttpTransport = (request: Request) => Promise<Response>;

export interface ServicesInitializedReceipt {
  readonly schema: "pirate.managed-web2-services-initialized/1";
  readonly prefix: string;
  readonly profileHash: Hex;
  readonly publishingOrigin: string;
  readonly publishingJournalEpoch: Hex;
  readonly publishingRestoreAnchorSha256: Hex;
  readonly recognitionNamespace: Hex;
  readonly recognitionProfileSha256: Hex;
  readonly recognitionJournalEpoch: Hex;
  readonly recognitionRestoreAnchorSha256: Hex;
  readonly registrationCount: number;
  readonly soleWriterVerified: true;
  readonly initializedAt: number;
}

export interface ProvisionedReadinessResult {
  readonly publishingUnscopedStatus: 403;
  readonly publishingUnscopedError: "managed_scoped_health_required";
  readonly recognitionProbeStatus: 404;
  readonly recognitionProbeError: "not_found";
  readonly journalsVerified: true;
  readonly publishingRegistrationCount: number;
}

export interface PublishingReadyReceipt {
  readonly schema: "pirate.managed-web2-publishing-ready/1";
  readonly profileHash: Hex;
  readonly publishingOrigin: string;
  readonly serviceProfileHash: Hex;
  readonly communityId: Hex;
  readonly grantSha256: string;
  readonly selectionDigest: Hex;
  readonly admissionReference: string;
  readonly pinCustody: "community" | "managed";
  readonly status: 200;
  readonly releaseConfigured: false;
  readonly verifiedAt: number;
}

const DEFAULT_HEALTH_TIMEOUT_MS = 15_000;

export async function writePrivateJsonAtomic(path: string, value: unknown): Promise<void> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const payload = `${canonical(value)}\n`;
  let wrote = false;
  try {
    const fh = await open(tmp, "wx", 0o600);
    wrote = true;
    try {
      await fh.writeFile(payload, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
    wrote = false;
    const dirHandle = await open(parent, "r");
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } finally {
    if (wrote) await unlink(tmp).catch(() => undefined);
  }
}

export async function provisionManagedWeb2Journals(input: {
  readonly packageDir: string;
  readonly expectedProfileHash: Hex;
  readonly stateDir: string;
  readonly publishingDb: D1Database;
  readonly recognitionDb: D1Database;
  readonly soleWriterVerified: boolean;
  readonly nowSeconds?: number;
  readonly earlySupersessionHost?: EarlySupersessionHostFence;
}): Promise<ServicesInitializedReceipt> {
  insist(input.soleWriterVerified === true, "managed_recognition_sole_writer_unverified", 409);
  const loaded = await loadManagedWeb2Package(input.packageDir, input.expectedProfileHash);
  await provisionManagedPublishingInputs(
    input.publishingDb,
    loaded.profile.publishing,
    loaded.profile.trust,
    input.nowSeconds,
    input.earlySupersessionHost
      ? { earlySupersessionHost: input.earlySupersessionHost }
      : undefined,
  );
  await provisionSharedRecognitionInputs(
    input.recognitionDb,
    loaded.profile.recognition,
    loaded.profile.trust,
  );
  const receipt: ServicesInitializedReceipt = {
    schema: "pirate.managed-web2-services-initialized/1",
    prefix: loaded.profile.prefix,
    profileHash: loaded.profileHash,
    publishingOrigin: loaded.publishing.origin,
    publishingJournalEpoch: loaded.publishing.journal.epoch,
    publishingRestoreAnchorSha256: loaded.publishing.journal.restoreAnchorSha256,
    recognitionNamespace: bytes32(loaded.recognition.profile.namespace),
    recognitionProfileSha256: bytes32(loaded.recognition.profile.sha256),
    recognitionJournalEpoch: loaded.recognition.journal.epoch,
    recognitionRestoreAnchorSha256: loaded.recognition.journal.restoreAnchorSha256,
    registrationCount: loaded.publishing.registrations.length,
    soleWriterVerified: true,
    initializedAt: Date.now(),
  };
  await writePrivateJsonAtomic(join(input.stateDir, "services-initialized.json"), receipt);
  return receipt;
}

async function sendRequestJson(
  request: Request,
  transport?: ManagedHttpTransport,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = transport
    ? await transport(request)
    : await fetch(request, { signal: AbortSignal.timeout(DEFAULT_HEALTH_TIMEOUT_MS) });
  let parsed: Record<string, unknown> | null = null;
  try {
    const raw: unknown = await response.json();
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed };
}

export async function verifyManagedWeb2ProvisionedReadiness(input: {
  readonly loaded: LoadedManagedWeb2Package;
  readonly publishingDb: D1Database;
  readonly recognitionDb: D1Database;
  readonly transport?: ManagedHttpTransport;
}): Promise<ProvisionedReadinessResult> {
  const { loaded } = input;
  const pubRes = await sendRequestJson(
    new Request(`${loaded.publishing.origin}/health`, { method: "GET", redirect: "manual" }),
    input.transport,
  );
  insist(
    pubRes.status === 403 && pubRes.body?.error === "managed_scoped_health_required",
    "managed_web2_publishing_not_provisioned",
    503,
  );
  await new ManagedPublishingJournal(input.publishingDb, loaded.publishing).installation();
  const expectedRegCount = loaded.publishing.registrations.length;
  const regRow = await input.publishingDb
    .withSession("first-primary")
    .prepare("SELECT COUNT(*) AS n FROM managed_publishing_registrations")
    .first<{ n: number }>();
  insist(
    regRow !== null && Number(regRow.n) === expectedRegCount && expectedRegCount > 0,
    "managed_web2_publishing_not_provisioned",
    503,
  );
  const recRow = await input.recognitionDb
    .withSession("first-primary")
    .prepare(
      "SELECT profile_sha256,journal_epoch,restore_anchor_sha256 FROM shared_recognition_installation WHERE namespace=?",
    )
    .bind(loaded.recognition.profile.namespace)
    .first<{
      profile_sha256: string;
      journal_epoch: string;
      restore_anchor_sha256: string;
    }>();
  insist(
    recRow?.profile_sha256 === loaded.recognition.profile.sha256 &&
      recRow.journal_epoch === loaded.recognition.journal.epoch &&
      recRow.restore_anchor_sha256 === loaded.recognition.journal.restoreAnchorSha256,
    "managed_web2_recognition_not_provisioned",
    503,
  );
  // Require the Worker's own JSON 404 {"error":"not_found"} so a generic HTML
  // or empty 404 from an unrouted origin cannot falsely pass Stage 2.
  const recRes = await sendRequestJson(
    new Request(`${loaded.recognition.profile.origin}/health`, { method: "GET", redirect: "manual" }),
    input.transport,
  );
  insist(
    recRes.status === 404 && recRes.body?.error === "not_found",
    "managed_web2_recognition_unhealthy",
    503,
  );
  return {
    publishingUnscopedStatus: 403,
    publishingUnscopedError: "managed_scoped_health_required",
    recognitionProbeStatus: 404,
    recognitionProbeError: "not_found",
    journalsVerified: true,
    publishingRegistrationCount: Number(regRow.n),
  };
}

export async function verifyManagedWeb2PublishingReady(input: {
  readonly loaded: LoadedManagedWeb2Package;
  readonly stateDir?: string;
  readonly expectedServiceProfileHash?: Hex;
  readonly communityId: Hex;
  readonly grantSha256: string;
  readonly expectedSelectionDigest?: Hex;
  readonly expectedAdmissionReference?: string;
  readonly pinCustody: "community" | "managed";
  readonly transport?: ManagedHttpTransport;
}): Promise<PublishingReadyReceipt> {
  const { loaded } = input;
  const { status, body: parsed } = await sendRequestJson(
    new Request(`${loaded.publishing.origin}/health`, {
      method: "GET",
      redirect: "manual",
      headers: {
        "x-pirate-community": input.communityId,
        "x-pirate-owner-grant": input.grantSha256,
        "x-pirate-pin-custody": input.pinCustody,
      },
    }),
    input.transport,
  );
  // The Worker reads the community itself. These two of its refusals clear by waiting.
  const refusal = status === 503 ? parsed?.error : undefined;
  if (refusal === "managed_registration_not_safe" || refusal === "managed_canonical_unavailable")
    throw new CommunityError(refusal, 503);
  insist(status === 200 && parsed !== null, "managed_web2_scoped_health_failed", 503);
  const body = object(parsed);
  const ownerRelease = object(body.ownerRelease);
  const release = object(body.release);
  insist(
    body.service === "pirate-managed-web2/1" &&
      body.status === "available" &&
      typeof body.profileHash === "string" &&
      (!input.expectedServiceProfileHash || body.profileHash === input.expectedServiceProfileHash) &&
      release.configured === false &&
      ownerRelease.configured === true &&
      ownerRelease.grantSha256 === input.grantSha256 &&
      typeof ownerRelease.expiresAt === "number" &&
      typeof ownerRelease.selectionDigest === "string" &&
      typeof ownerRelease.admissionReference === "string" &&
      (!input.expectedSelectionDigest || ownerRelease.selectionDigest === input.expectedSelectionDigest) &&
      (!input.expectedAdmissionReference ||
        ownerRelease.admissionReference === input.expectedAdmissionReference),
    "managed_web2_scoped_health_mismatch",
    409,
  );
  const receipt: PublishingReadyReceipt = {
    schema: "pirate.managed-web2-publishing-ready/1",
    profileHash: loaded.profileHash,
    publishingOrigin: loaded.publishing.origin,
    serviceProfileHash: body.profileHash as Hex,
    communityId: input.communityId,
    grantSha256: input.grantSha256,
    selectionDigest: ownerRelease.selectionDigest as Hex,
    admissionReference: ownerRelease.admissionReference,
    pinCustody: input.pinCustody,
    status: 200,
    releaseConfigured: false,
    verifiedAt: Date.now(),
  };
  if (input.stateDir) {
    await writePrivateJsonAtomic(join(input.stateDir, "publishing-ready.json"), receipt);
  }
  return receipt;
}

export function sanitizeErrorCode(error: unknown): string {
  if (error instanceof CommunityError) return error.code;
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string" &&
    /^[a-zA-Z0-9_.-]{1,80}$/.test((error as { code: string }).code)
  ) {
    return (error as { code: string }).code;
  }
  return "managed_web2_external_error";
}
