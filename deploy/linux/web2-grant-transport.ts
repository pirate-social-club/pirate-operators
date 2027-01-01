/** Narrowly scoped first-grant transport for an authenticated generation-1
 * installation before attended import completes.
 *
 * Only two exact POST operations exist:
 *   - POST <serviceOrigin>/v1/publishing-grants/offer
 *   - POST <serviceOrigin>/v1/publishing-grants/deliver
 *
 * Callers cannot choose URLs, methods, headers, commands or extra fields.
 * The service-auth generation-1 secret never leaves the key agent process, is
 * never logged, and ordinary secret reads remain closed by web2-attended-import
 * until an attended import is accepted and installed.
 *
 * Trustworthy bootstrap evidence required before enabling this path:
 * A host-issuer-signed `pirate.web2-first-grant-bootstrap/1` record pinning:
 *   - installationId, generation (1), bindingPolicyDigest
 *   - pinned HTTPS serviceOrigin (included in policy.graph.allowedOrigins)
 *   - siteOrigin, communityId, directory (MegaETH 6343), ownerWallet, publisher
 *   - owner admission policy (version, sha256)
 *   - generation-1 service-auth credentialSha256
 *   - attended gate inputsTrust and managedInputsFile
 *   - active issuedAt..expiresAt window within the host binding policy window
 * Plus an explicit HTTP transport handler (no ambient network fetch). Without
 * both, the path stays closed and returns `first_grant_transport_unavailable`.
 *
 * Separate boundaries remain owned by their existing components:
 *   - Safe settlement & on-chain controller verification: central/grants and host
 *   - Independent allocation & budget limits check: grant client (checkedOffer/checkedDelivery)
 *   - Attended staging, proof and acceptance: web2-attended-import and host lease holder
 */
import { timingSafeEqual } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { zeroAddress, type Address, type Hex } from "viem";
import {
  canonical,
  CommunityError,
  exact,
  hashJson,
  hashText,
  insist,
  object,
} from "../../packages/community/common.ts";
import { address, httpsOrigin } from "../../packages/community/manifest-core.ts";
import { catalogOwner } from "../../packages/community/owner-policy.ts";
import {
  ownerAuthorizationRecord,
  ownerAuthorizationTypedData,
  type OwnerAuthorization,
  type SignedOwnerAuthorization,
} from "../../packages/community/owner-authorization-typed-data.ts";
import {
  managedDigest,
  managedGrantScope,
} from "../../packages/release/managed-publishing-admission.ts";
import { requireOwnerGrantTime } from "../../packages/release/owner-grant.ts";
import { readCanonicalBytes } from "../../packages/recognition/canonical-protocol.ts";
import {
  installationReference,
  privateDirectory,
  type OperationLease,
} from "./backend-state.ts";
import {
  canonicalPublicKeyIdentity,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import { validateAttendedGate, type AttendedGate } from "./web2-attended-import.ts";
import {
  assertTenYearPublishingWindow,
  TEN_YEAR_OWNER_WINDOW_SECONDS,
  type ReviewedPublishingWindow,
} from "./web2-grant-contract.ts";
import { selectedWeb2Network } from "./web2-network-profile.ts";
import {
  authenticateInstalledWeb2ManagedServiceInputs,
  type InstalledWeb2ManagedServiceInputs,
} from "./web2-managed-service-inputs.ts";
import type { ConfiguredGrantSelection } from "./web2-operator-inputs.ts";
import { configuredGrantSelection } from "./web2-publishing-attachment.ts";
import type {
  createManagedKeyClient,
  ManagedKeyChannelClock,
} from "./managed-key-channel.ts";

export const FIRST_GRANT_BOOTSTRAP_SCHEMA =
  "pirate.web2-first-grant-bootstrap/1" as const;
export const FIRST_GRANT_TRANSPORT_TIMEOUT_MS = 15_000;
export const FIRST_GRANT_REQUEST_LIMIT_BYTES = 40 * 1024;
export const FIRST_GRANT_OFFER_RESPONSE_LIMIT_BYTES = 65_536;
export const FIRST_GRANT_DELIVERY_RESPONSE_LIMIT_BYTES = 262_144;
export const FIRST_GRANT_DELIVERY_IPC_LIMIT_BYTES =
  FIRST_GRANT_DELIVERY_RESPONSE_LIMIT_BYTES + 8_192;

const MIN_EPOCH_MS = 1_000_000_000_000;
const HEX64 = /^[a-f0-9]{64}$/;
const SERVICE_AUTH_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export interface FirstGrantBootstrapEvidence {
  schema: typeof FIRST_GRANT_BOOTSTRAP_SCHEMA;
  installationId: string;
  generation: 1;
  serviceOrigin: string;
  /** Optional distinct publishing worker origin when grant endpoints are
   * served on `serviceOrigin` and managed publishing runs on `managedOrigin`.
   * Defaults to `serviceOrigin` when omitted. */
  managedOrigin?: string;
  siteOrigin: string;
  communityId: Hex;
  directory: Address;
  ownerWallet: Address;
  publisher: Address;
  policy: { version: string; sha256: Hex };
  credentialSha256: Hex;
  inputsTrust: TrustAnchor;
  managedInputsFile: string;
  bindingPolicyDigest: string;
  publishingWindow: ReviewedPublishingWindow;
  issuedAt: number;
  expiresAt: number;
}

export type FirstGrantHttpTransport = (request: Request) => Promise<Response>;

export interface FirstGrantOfferInput {
  communityId: Hex;
}

export interface FirstGrantOfferResult {
  selection: ConfiguredGrantSelection;
  commitment: Hex;
  requestDigest: Hex;
}

export interface FirstGrantDeliveryInput {
  communityId: Hex;
  commitment: Hex;
  requestDigest: Hex;
  signed: SignedOwnerAuthorization;
}

export interface FirstGrantDeliveryResult {
  packet: {
    commitment: Hex;
    initialized: Hex;
    record: SignedRecord<InstalledWeb2ManagedServiceInputs>;
  };
  sealDigest: Hex;
}

export interface FirstGrantTransportConfig {
  /** Signed host-issuer bootstrap record pinning this installation, its
   * generation-1 service credential digest, attended gate and service origin. */
  evidence: SignedRecord<FirstGrantBootstrapEvidence>;
  /** Explicit HTTP handler. No default global fetch is ever used here. */
  send: FirstGrantHttpTransport;
  /** Optional safe-settlement verification run before using the credential. */
  verifySafeSettlement?: (binding: {
    installationId: string;
    communityId: Hex;
  }) => Promise<void>;
  /** Optional host-policy integrity/freshness guard run before each request. */
  beforeRequest?: () => Promise<void>;
  /** Optional request timeout override, bounded to [100, FIRST_GRANT_TRANSPORT_TIMEOUT_MS]. */
  timeoutMs?: number;
}

export interface FirstGrantTransport {
  offer(input: FirstGrantOfferInput): Promise<FirstGrantOfferResult>;
  deliver(input: FirstGrantDeliveryInput): Promise<FirstGrantDeliveryResult>;
}

export interface FirstGrantBootstrapExpectations {
  installationId: string;
  attended: AttendedGate;
  bindingPolicyDigest?: string;
  siteOrigin?: string;
  publisher?: Address;
  communityId?: Hex;
  allowedOrigins?: readonly string[];
  policyWindow?: { issuedAt: number; expiresAt: number };
  now?: () => number;
}

const signingWire = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_key, item) =>
      typeof item === "bigint" ? String(item) : item,
    ),
  );

export function firstGrantConsentRequestDigest(
  authorization: OwnerAuthorization,
  directory: Address,
): Hex {
  const network = selectedWeb2Network("testnet");
  const typed = ownerAuthorizationTypedData(authorization, {
    schema: "pirate.community-config/4",
    communityId: managedDigest(authorization.communityId),
    chainId: network.chainId,
    directory,
  });
  return hashJson(signingWire(typed));
}

function asBootstrapError(error: unknown): never {
  if (
    error instanceof CommunityError &&
    (error.code === "first_grant_bootstrap_invalid" ||
      error.code === "first_grant_bootstrap_expired")
  ) {
    throw error;
  }
  throw new CommunityError("first_grant_bootstrap_invalid", 409);
}

/** Verify the signed host-issuer bootstrap record against `trust`, the
 * attended gate, optional host policy pins, and the active ms validity window. */
export function verifyFirstGrantBootstrapEvidence(
  record: SignedRecord<FirstGrantBootstrapEvidence>,
  trust: TrustAnchor,
  expected: FirstGrantBootstrapExpectations,
): FirstGrantBootstrapEvidence {
  try {
    const cloned = structuredClone(record);
    exact(object(cloned), ["schema", "keyId", "body", "signature"]);
    const body = verifyRecord(cloned, structuredClone(trust));
    exact(object(body), [
      "schema",
      "installationId",
      "generation",
      "serviceOrigin",
      ...(Object.hasOwn(body, "managedOrigin") ? ["managedOrigin"] : []),
      "siteOrigin",
      "communityId",
      "directory",
      "ownerWallet",
      "publisher",
      "policy",
      "credentialSha256",
      "inputsTrust",
      "managedInputsFile",
      "bindingPolicyDigest",
      "publishingWindow",
      "issuedAt",
      "expiresAt",
    ]);
    const policy = object(body.policy);
    exact(policy, ["version", "sha256"]);
    const inputsTrust = object(body.inputsTrust);
    exact(inputsTrust, ["keyId", "spki"]);
    canonicalPublicKeyIdentity(body.inputsTrust);
    const rawWindow = object(body.publishingWindow);
    exact(rawWindow, ["validFrom", "expiresAt"]);
    const nowMs = (expected.now ?? Date.now)();
    const nowSec = Math.floor(nowMs / 1000);
    const publishingWindow = assertTenYearPublishingWindow(
      {
        validFrom: rawWindow.validFrom as number,
        expiresAt: rawWindow.expiresAt as number,
      },
      nowSec,
    );

    const serviceOrigin = httpsOrigin(body.serviceOrigin);
    const managedOrigin =
      body.managedOrigin === undefined
        ? serviceOrigin
        : httpsOrigin(body.managedOrigin);
    const siteOrigin = httpsOrigin(body.siteOrigin);
    const communityId = managedDigest(body.communityId);
    const directory = address(body.directory);
    const ownerWallet = address(body.ownerWallet);
    const publisher = address(body.publisher);
    const policySha256 = managedDigest(policy.sha256);
    const credentialSha256 = managedDigest(body.credentialSha256);

    insist(
      body.schema === FIRST_GRANT_BOOTSTRAP_SCHEMA &&
        body.generation === 1 &&
        installationReference(body.installationId) &&
        body.installationId === expected.installationId &&
        serviceOrigin === body.serviceOrigin &&
        (body.managedOrigin === undefined ||
          managedOrigin === body.managedOrigin) &&
        siteOrigin === body.siteOrigin &&
        communityId === body.communityId &&
        directory === body.directory &&
        directory !== zeroAddress &&
        ownerWallet === body.ownerWallet &&
        ownerWallet !== zeroAddress &&
        publisher === body.publisher &&
        publisher !== zeroAddress &&
        publisher !== ownerWallet &&
        typeof policy.version === "string" &&
        catalogOwner({ version: policy.version, sha256: policySha256 }) &&
        credentialSha256 === body.credentialSha256 &&
        typeof body.managedInputsFile === "string" &&
        isAbsolute(body.managedInputsFile) &&
        resolve(body.managedInputsFile) === body.managedInputsFile &&
        body.managedInputsFile !== "/" &&
        body.managedInputsFile === expected.attended.managedInputsFile &&
        canonical(body.inputsTrust) === canonical(expected.attended.inputsTrust) &&
        typeof body.bindingPolicyDigest === "string" &&
        HEX64.test(body.bindingPolicyDigest) &&
        (expected.bindingPolicyDigest === undefined ||
          body.bindingPolicyDigest === expected.bindingPolicyDigest) &&
        (expected.siteOrigin === undefined ||
          siteOrigin === expected.siteOrigin) &&
        (expected.publisher === undefined ||
          publisher === expected.publisher) &&
        (expected.communityId === undefined ||
          communityId === expected.communityId) &&
        (expected.allowedOrigins === undefined ||
          (expected.allowedOrigins.includes(serviceOrigin) &&
            expected.allowedOrigins.includes(managedOrigin))) &&
        Number.isSafeInteger(body.issuedAt) &&
        body.issuedAt >= MIN_EPOCH_MS &&
        Number.isSafeInteger(body.expiresAt) &&
        body.expiresAt > body.issuedAt &&
        (expected.policyWindow === undefined ||
          (body.issuedAt >= expected.policyWindow.issuedAt &&
            body.expiresAt <= expected.policyWindow.expiresAt)),
      "first_grant_bootstrap_invalid",
      409,
    );
    const normalized: FirstGrantBootstrapEvidence = {
      schema: FIRST_GRANT_BOOTSTRAP_SCHEMA,
      installationId: body.installationId,
      generation: 1,
      serviceOrigin,
      ...(body.managedOrigin !== undefined ? { managedOrigin } : {}),
      siteOrigin,
      communityId,
      directory,
      ownerWallet,
      publisher,
      policy: { version: policy.version, sha256: policySha256 },
      credentialSha256,
      inputsTrust: {
        keyId: String(inputsTrust.keyId),
        spki: String(inputsTrust.spki),
      },
      managedInputsFile: body.managedInputsFile,
      bindingPolicyDigest: body.bindingPolicyDigest,
      publishingWindow,
      issuedAt: body.issuedAt,
      expiresAt: body.expiresAt,
    };
    insist(
      canonical(normalized) === canonical(body),
      "first_grant_bootstrap_invalid",
      409,
    );
    insist(
      Number.isSafeInteger(nowMs) &&
        normalized.issuedAt <= nowMs &&
        nowMs < normalized.expiresAt,
      "first_grant_bootstrap_expired",
      409,
    );
    return normalized;
  } catch (error) {
    asBootstrapError(error);
  }
}

export async function validateFirstGrantTransportConfig(
  config: FirstGrantTransportConfig,
  trust: TrustAnchor,
  expected: FirstGrantBootstrapExpectations,
): Promise<{
  evidenceRecord: SignedRecord<FirstGrantBootstrapEvidence>;
  evidence: FirstGrantBootstrapEvidence;
  timeoutMs: number;
}> {
  insist(
    config !== null &&
      typeof config === "object" &&
      !Array.isArray(config) &&
      typeof config.send === "function",
    "first_grant_bootstrap_invalid",
    409,
  );
  const timeoutMs = config.timeoutMs ?? FIRST_GRANT_TRANSPORT_TIMEOUT_MS;
  insist(
    Number.isSafeInteger(timeoutMs) &&
      timeoutMs >= 100 &&
      timeoutMs <= FIRST_GRANT_TRANSPORT_TIMEOUT_MS,
    "first_grant_bootstrap_invalid",
    409,
  );
  await validateAttendedGate(expected.attended);
  const evidenceRecord = structuredClone(config.evidence);
  const evidence = verifyFirstGrantBootstrapEvidence(
    evidenceRecord,
    trust,
    expected,
  );
  return { evidenceRecord, evidence, timeoutMs };
}

export function validateFirstGrantOfferInput(raw: unknown): FirstGrantOfferInput {
  try {
    const body = object(raw);
    exact(body, ["communityId"]);
    const communityId = managedDigest(body.communityId);
    insist(communityId === body.communityId, "first_grant_request_invalid", 400);
    return { communityId };
  } catch {
    throw new CommunityError("first_grant_request_invalid", 400);
  }
}

export function validateFirstGrantDeliveryInput(
  raw: unknown,
): FirstGrantDeliveryInput {
  let body: Record<string, unknown>;
  let communityId: Hex;
  let commitment: Hex;
  let requestDigest: Hex;
  let signedRaw: Record<string, unknown>;
  try {
    body = object(raw);
    exact(body, ["communityId", "commitment", "requestDigest", "signed"]);
    communityId = managedDigest(body.communityId);
    commitment = managedDigest(body.commitment);
    requestDigest = managedDigest(body.requestDigest);
    insist(
      communityId === body.communityId &&
        commitment === body.commitment &&
        requestDigest === body.requestDigest,
      "first_grant_request_invalid",
      400,
    );
    signedRaw = object(body.signed);
    exact(signedRaw, ["authorization", "signature"]);
    const authRaw = object(signedRaw.authorization);
    exact(authRaw, [
      "schema",
      "communityId",
      "ownerWallet",
      "policy",
      "validFrom",
      "expiresAt",
    ]);
    exact(object(authRaw.policy), ["version", "sha256"]);
  } catch {
    throw new CommunityError("first_grant_request_invalid", 400);
  }

  let signed: SignedOwnerAuthorization;
  try {
    signed = ownerAuthorizationRecord(signedRaw);
  } catch {
    throw new CommunityError("first_grant_consent_changed", 403);
  }
  insist(
    signed.authorization.schema === "pirate.owner-publishing-authorization/2" &&
      canonical(signed) === canonical(signedRaw) &&
      signed.authorization.communityId === communityId,
    "first_grant_consent_changed",
    403,
  );
  const validated: FirstGrantDeliveryInput = {
    communityId,
    commitment,
    requestDigest,
    signed,
  };
  insist(
    Buffer.byteLength(canonical(validated), "utf8") <=
      FIRST_GRANT_REQUEST_LIMIT_BYTES,
    "first_grant_request_invalid",
    400,
  );
  return validated;
}

export function validateFirstGrantClientOfferResult(
  value: unknown,
): FirstGrantOfferResult {
  try {
    const offer = object(value);
    exact(offer, ["selection", "commitment", "requestDigest"]);
    const commitment = managedDigest(offer.commitment);
    const requestDigest = managedDigest(offer.requestDigest);
    const rawSelection = object(offer.selection);
    const scope = managedGrantScope(rawSelection.scope);
    const selection = configuredGrantSelection(
      rawSelection as unknown as ConfiguredGrantSelection,
      scope,
    );
    insist(
      selection.admissionReference === "initial:" + commitment &&
        !selection.grant.earlySupersession,
      "first_grant_response_changed",
      409,
    );
    return { selection, commitment, requestDigest };
  } catch {
    throw new CommunityError("first_grant_response_changed", 409);
  }
}

export function validateFirstGrantClientDeliveryResult(
  value: unknown,
  expectedCommitment: Hex,
): FirstGrantDeliveryResult {
  try {
    const delivery = object(value);
    exact(delivery, ["packet", "sealDigest"]);
    const packet = object(delivery.packet);
    exact(packet, ["commitment", "initialized", "record"]);
    const commitment = managedDigest(packet.commitment);
    const initialized = managedDigest(packet.initialized);
    const sealDigest = managedDigest(delivery.sealDigest);
    exact(object(packet.record), ["schema", "keyId", "body", "signature"]);
    insist(
      commitment === expectedCommitment && hashJson(packet) === sealDigest,
      "first_grant_response_changed",
      409,
    );
    return {
      packet: {
        commitment,
        initialized,
        record: packet.record as SignedRecord<InstalledWeb2ManagedServiceInputs>,
      },
      sealDigest,
    };
  } catch {
    throw new CommunityError("first_grant_response_changed", 409);
  }
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Once attended import has staged a request, written its proof, or installed
 * managedInputsFile, the first-grant bootstrap transport stays closed. */
export async function assertFirstGrantNotCompleted(
  managedInputsFile: string,
): Promise<void> {
  await privateDirectory(dirname(managedInputsFile));
  if (
    (await pathExists(managedInputsFile)) ||
    (await pathExists(managedInputsFile + ".attended-proof"))
  ) {
    throw new CommunityError("first_grant_already_completed", 409);
  }
  if (await pathExists(managedInputsFile + ".attended-request")) {
    throw new CommunityError("first_grant_already_staged", 409);
  }
}

function validateOfferResponse(
  raw: unknown,
  evidence: FirstGrantBootstrapEvidence,
  nowSeconds: number,
): FirstGrantOfferResult {
  try {
    const offer = object(raw);
    exact(offer, ["selection", "commitment", "requestDigest"]);
    const commitment = managedDigest(offer.commitment);
    const requestDigest = managedDigest(offer.requestDigest);
    const rawSelection = object(offer.selection);
    const scope = managedGrantScope(rawSelection.scope);
    const selection = configuredGrantSelection(
      rawSelection as unknown as ConfiguredGrantSelection,
      scope,
    );
    const expectedDigest = firstGrantConsentRequestDigest(
      {
        schema: "pirate.owner-publishing-authorization/2",
        communityId: evidence.communityId,
        ownerWallet: evidence.ownerWallet,
        policy: evidence.policy,
        validFrom: selection.grant.validFrom,
        expiresAt: selection.grant.expiresAt,
      },
      evidence.directory,
    );
    insist(
      selection.admissionReference === "initial:" + commitment &&
        scope.hostInstallationId === evidence.installationId &&
        scope.communityId === evidence.communityId &&
        scope.origin === evidence.siteOrigin &&
        scope.ownerWallet === evidence.ownerWallet &&
        scope.controller === evidence.ownerWallet &&
        scope.publisher === evidence.publisher &&
        scope.publisher !== scope.controller &&
        canonical(scope.policy) === canonical(evidence.policy) &&
        !selection.grant.earlySupersession &&
        selection.grant.validFrom === evidence.publishingWindow.validFrom &&
        selection.grant.expiresAt === evidence.publishingWindow.expiresAt &&
        selection.grant.expiresAt - selection.grant.validFrom ===
          TEN_YEAR_OWNER_WINDOW_SECONDS &&
        requestDigest === expectedDigest &&
        canonical(offer) === canonical({ selection, commitment, requestDigest }),
      "first_grant_response_changed",
      409,
    );
    assertTenYearPublishingWindow(selection.grant, nowSeconds);
    return { selection, commitment, requestDigest };
  } catch {
    throw new CommunityError("first_grant_response_changed", 409);
  }
}

function validateDeliveryResponse(
  raw: unknown,
  request: FirstGrantDeliveryInput,
  evidence: FirstGrantBootstrapEvidence,
  nowSeconds: number,
): FirstGrantDeliveryResult {
  try {
    const delivery = object(raw);
    exact(delivery, ["packet", "sealDigest"]);
    const packet = object(delivery.packet);
    exact(packet, ["commitment", "initialized", "record"]);
    const commitment = managedDigest(packet.commitment);
    const initialized = managedDigest(packet.initialized);
    const sealDigest = managedDigest(delivery.sealDigest);
    exact(object(packet.record), ["schema", "keyId", "body", "signature"]);
    insist(
      commitment === request.commitment && hashJson(packet) === sealDigest,
      "first_grant_response_changed",
      409,
    );
    const record =
      packet.record as SignedRecord<InstalledWeb2ManagedServiceInputs>;
    const { body, r } = authenticateInstalledWeb2ManagedServiceInputs(
      record,
      evidence.inputsTrust,
      evidence.installationId,
    );
    const expectedManagedOrigin =
      evidence.managedOrigin ?? evidence.serviceOrigin;
    managedDigest(body.managedProfileHash);
    insist(
      body.managedProfileGeneration === 1 &&
        canonical(body.serviceTrust) === canonical(evidence.inputsTrust) &&
        r.admissionReference === "initial:" + commitment &&
        r.serviceOrigin === expectedManagedOrigin &&
        r.deployment.managedOrigin === expectedManagedOrigin &&
        r.deployment.directoryProfile.directory === evidence.directory &&
        r.scope.hostInstallationId === evidence.installationId &&
        r.scope.communityId === evidence.communityId &&
        r.scope.origin === evidence.siteOrigin &&
        r.scope.ownerWallet === evidence.ownerWallet &&
        r.scope.controller === evidence.ownerWallet &&
        r.scope.publisher === evidence.publisher &&
        r.scope.publisher !== r.scope.controller &&
        canonical(r.scope.policy) === canonical(evidence.policy) &&
        r.credential.keyReference === "service-auth" &&
        r.credential.generation === 1 &&
        r.credential.sha256 === evidence.credentialSha256 &&
        r.custody.keyReference === "publisher" &&
        r.custody.generation === 1 &&
        r.custody.installationId === evidence.installationId &&
        r.custody.publisher === evidence.publisher &&
        !r.grant.earlySupersession &&
        r.grant.validFrom === evidence.publishingWindow.validFrom &&
        r.grant.expiresAt === evidence.publishingWindow.expiresAt &&
        r.grant.expiresAt - r.grant.validFrom ===
          TEN_YEAR_OWNER_WINDOW_SECONDS &&
        r.grant.validFrom === request.signed.authorization.validFrom &&
        r.grant.expiresAt === request.signed.authorization.expiresAt &&
        canonical(delivery) ===
          canonical({
            packet: { commitment, initialized, record },
            sealDigest,
          }),
      "first_grant_response_changed",
      409,
    );
    assertTenYearPublishingWindow(r.grant, nowSeconds);
    return { packet: { commitment, initialized, record }, sealDigest };
  } catch {
    throw new CommunityError("first_grant_response_changed", 409);
  }
}

function buildPinnedRequest(
  operation: "offer" | "deliver",
  wireBody: FirstGrantOfferInput | FirstGrantDeliveryInput,
  evidence: FirstGrantBootstrapEvidence,
  secretBytes: Uint8Array,
  signal: AbortSignal,
): Request {
  let secret: string;
  try {
    secret = new TextDecoder("utf-8", { fatal: true }).decode(secretBytes);
  } catch {
    throw new CommunityError("first_grant_credential_changed", 409);
  }
  insist(
    SERVICE_AUTH_TOKEN_RE.test(secret),
    "first_grant_credential_changed",
    409,
  );
  const actual = Buffer.from(hashText(secret).slice(2), "hex");
  const expected = Buffer.from(evidence.credentialSha256.slice(2), "hex");
  insist(
    actual.length === expected.length && timingSafeEqual(actual, expected),
    "first_grant_credential_changed",
    409,
  );
  const payload = canonical(wireBody);
  insist(
    Buffer.byteLength(payload, "utf8") <= FIRST_GRANT_REQUEST_LIMIT_BYTES,
    "first_grant_request_invalid",
    400,
  );
  return new Request(
    `${evidence.serviceOrigin}/v1/publishing-grants/${operation}`,
    {
      method: "POST",
      redirect: "manual",
      cache: "no-store",
      signal,
      headers: {
        "content-type": "application/json",
        "x-pirate-installation": evidence.installationId,
        authorization: "Bearer " + secret,
      },
      body: payload,
    },
  );
}

export async function executeFirstGrantOperation(input: {
  operation: "offer" | "deliver";
  rawBody: unknown;
  evidenceRecord: SignedRecord<FirstGrantBootstrapEvidence>;
  send: FirstGrantHttpTransport;
  verifySafeSettlement?: FirstGrantTransportConfig["verifySafeSettlement"];
  beforeRequest?: FirstGrantTransportConfig["beforeRequest"];
  timeoutMs: number;
  trust: TrustAnchor;
  installationId: string;
  attended: AttendedGate;
  lease: Pick<OperationLease, "assertHeld">;
  proceed: () => void;
  stopSignal: AbortSignal;
  clock?: ManagedKeyChannelClock;
  readSecret: <T>(use: (bytes: Uint8Array) => Promise<T> | T) => Promise<T>;
}): Promise<FirstGrantOfferResult | FirstGrantDeliveryResult> {
  const now = input.clock?.now ?? Date.now;
  const schedule =
    input.clock?.setTimeout ??
    ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const cancel =
    input.clock?.clearTimeout ??
    ((handle: unknown) =>
      clearTimeout(handle as ReturnType<typeof setTimeout>));

  const evidence = verifyFirstGrantBootstrapEvidence(
    input.evidenceRecord,
    input.trust,
    {
      installationId: input.installationId,
      attended: input.attended,
      now,
    },
  );
  const nowSeconds = Math.floor(now() / 1000);

  let validatedOffer: FirstGrantOfferInput | undefined;
  let validatedDeliver: FirstGrantDeliveryInput | undefined;
  if (input.operation === "offer") {
    validatedOffer = validateFirstGrantOfferInput(input.rawBody);
    insist(
      validatedOffer.communityId === evidence.communityId,
      "first_grant_scope_changed",
      409,
    );
  } else {
    validatedDeliver = validateFirstGrantDeliveryInput(input.rawBody);
    insist(
      validatedDeliver.communityId === evidence.communityId,
      "first_grant_scope_changed",
      409,
    );
    const auth = validatedDeliver.signed.authorization;
    const expectedDigest = firstGrantConsentRequestDigest(
      auth,
      evidence.directory,
    );
    insist(
      auth.schema === "pirate.owner-publishing-authorization/2" &&
        auth.communityId === evidence.communityId &&
        auth.ownerWallet === evidence.ownerWallet &&
        canonical(auth.policy) === canonical(evidence.policy) &&
        nowSeconds >= auth.validFrom &&
        nowSeconds < auth.expiresAt &&
        validatedDeliver.requestDigest === expectedDigest,
      "first_grant_consent_changed",
      403,
    );
  }

  await assertFirstGrantNotCompleted(evidence.managedInputsFile);
  await input.beforeRequest?.();
  if (input.verifySafeSettlement) {
    try {
      await input.verifySafeSettlement({
        installationId: evidence.installationId,
        communityId: evidence.communityId,
      });
    } catch (error) {
      if (error instanceof CommunityError) throw error;
      throw new CommunityError("first_grant_settlement_required", 409);
    }
  }
  input.proceed();
  await input.lease.assertHeld();

  const controller = new AbortController();
  const onStop = () => controller.abort(new Error("key_agent_stopped"));
  if (input.stopSignal.aborted) onStop();
  else input.stopSignal.addEventListener("abort", onStop, { once: true });

  let timer: unknown;
  try {
    const request = await input.readSecret((bytes) =>
      buildPinnedRequest(
        input.operation,
        validatedOffer ?? validatedDeliver!,
        evidence,
        bytes,
        controller.signal,
      ),
    );
    await assertFirstGrantNotCompleted(evidence.managedInputsFile);
    input.proceed();
    await input.lease.assertHeld();

    const uncertain = () =>
      new CommunityError("first_grant_transport_uncertain", 503);
    let response: Response;
    let onAbort: (() => void) | undefined;
    try {
      response = await Promise.race([
        input.send(request),
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(uncertain());
          if (controller.signal.aborted) {
            onAbort();
            return;
          }
          controller.signal.addEventListener("abort", onAbort, { once: true });
          timer = schedule(() => {
            controller.abort(uncertain());
          }, input.timeoutMs);
        }),
      ]);
    } catch {
      input.proceed();
      await input.lease.assertHeld();
      throw uncertain();
    } finally {
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
    }

    input.proceed();
    await input.lease.assertHeld();

    if (
      response.redirected ||
      (response.url !== "" && response.url !== request.url) ||
      (response.status >= 300 && response.status < 400) ||
      response.status === 408 ||
      response.status >= 500 ||
      response.status < 200
    ) {
      await response.body?.cancel().catch(() => {});
      throw uncertain();
    }
    if (response.status >= 400 && response.status < 500) {
      await response.body?.cancel().catch(() => {});
      throw new CommunityError("first_grant_service_refused", response.status);
    }
    if (
      response.status !== 200 ||
      response.headers.get("content-type") !== "application/json" ||
      response.headers.get("cache-control") !== "no-store"
    ) {
      await response.body?.cancel().catch(() => {});
      throw uncertain();
    }

    const maxBytes =
      input.operation === "offer"
        ? FIRST_GRANT_OFFER_RESPONSE_LIMIT_BYTES
        : FIRST_GRANT_DELIVERY_RESPONSE_LIMIT_BYTES;
    let parsed: unknown;
    try {
      const bytes = await readCanonicalBytes(
        response,
        maxBytes,
        controller.signal,
      );
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      parsed = JSON.parse(text);
      insist(JSON.stringify(parsed) === text, "first_grant_transport_uncertain", 503);
    } catch {
      input.proceed();
      await input.lease.assertHeld();
      throw uncertain();
    }

    input.proceed();
    await input.lease.assertHeld();

    const responseNowSeconds = Math.floor(now() / 1000);
    const result =
      input.operation === "offer"
        ? validateOfferResponse(parsed, evidence, responseNowSeconds)
        : validateDeliveryResponse(
            parsed,
            validatedDeliver!,
            evidence,
            responseNowSeconds,
          );

    await assertFirstGrantNotCompleted(evidence.managedInputsFile);
    input.proceed();
    await input.lease.assertHeld();
    return result;
  } finally {
    if (timer !== undefined) cancel(timer);
    input.stopSignal.removeEventListener("abort", onStop);
  }
}

/** Pinned no-redirect HTTPS transport restricted to the two exact first-grant
 * endpoints on the host-issuer-pinned `serviceOrigin`. */
export function createPinnedHttpsFirstGrantTransport(
  serviceOriginInput: string,
  fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): FirstGrantHttpTransport {
  const origin = httpsOrigin(serviceOriginInput);
  const allowedUrls = new Set([
    `${origin}/v1/publishing-grants/offer`,
    `${origin}/v1/publishing-grants/deliver`,
  ]);
  return async (request: Request): Promise<Response> => {
    insist(
      request.method === "POST" && allowedUrls.has(request.url),
      "first_grant_request_invalid",
      400,
    );
    const response = await fetchImpl(request, {
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    });
    insist(!response.redirected, "first_grant_transport_uncertain", 503);
    return response;
  };
}

/** Narrow client wrapper exposing only the two first-grant operations over the
 * authenticated managed key channel, without exposing any other agent action. */
export function createFirstGrantTransport(
  channel: Pick<
    Awaited<ReturnType<typeof createManagedKeyClient>>,
    "firstGrantOffer" | "firstGrantDeliver"
  >,
): FirstGrantTransport {
  return {
    async offer(input) {
      return channel.firstGrantOffer(validateFirstGrantOfferInput(input));
    },
    async deliver(input) {
      return channel.firstGrantDeliver(validateFirstGrantDeliveryInput(input));
    },
  };
}
