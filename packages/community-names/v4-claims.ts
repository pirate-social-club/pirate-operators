// Independently owned V5 quote, grant-only free-claim preparation, resolution,
// and canonical receipt reconciliation.
// Provenance: adapted from pirate-social-club/pirate-registry feat/shared-names-v5-20261228
// (contract src/ approved at 0fda099b731dda51c98dba9dbf46e4e52a7b737c, finalized PR #5 at
// 617c63a12b7d20cb345aae0497c8a9a101868547, tree 8834420c5cc3d516e769457cac94847bb1f33c59,
// packages/sdk/src/{shared-names-v5,shared-v5-receipts}.ts and packages/resolver/src/shared-v5-read.ts);
// no workspace link back to pirate-registry.
import { createHash } from "node:crypto";
import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  hexToBytes,
  keccak256,
  parseEventLogs,
  parseTransaction,
  recoverTransactionAddress,
  type Abi,
  type Address,
  type Hex,
  type TransactionSerialized,
} from "viem";
import {
  addrKey,
  decodeRdata,
  decodeRRset,
  dnsKey,
  dnsRecordRelativeName,
  DNS_TYPES,
  requireCanonicalSharedLabel,
  requireCanonicalTldLabel,
  requireNonzeroAddress,
  requireNonzeroBytes32,
  requireUint64,
  requireV4,
  RRTYPE,
  sharedNameKeyFor,
  sharedNamespaceIdFor,
  sharedTokenIdFor,
  textKey,
  visibleLengthV5,
  type DnsType,
} from "./v4-codec.ts";
import {
  readVerifiedPaymentTokenDecimals,
  verifySharedSourceV4,
  type PinnedBlock,
  type SharedRegistrySourceV4,
  type SharedV4SourceOptions,
  type V4ChainId,
} from "./v4-source.ts";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
const ZERO_DIGEST = `0x${"0".repeat(64)}` as Hex;
const MAX_AUTHORITY_LIFETIME = 30n * 86400n;
const DEFAULT_LOG_SCAN_CHUNK_BLOCKS = 2_000n;

export interface NamespaceAttestationV5 {
  action: number;
  namespaceId: Hex;
  controller: Address;
  authorizationHash: Hex;
  evidenceHash: Hex;
  observedAt: bigint;
  validUntil: bigint;
  submitBy: bigint;
  checkerEpoch: bigint;
  expectedRevision: bigint;
}

export interface ScopeAuthorizationV4 {
  namespaceId: Hex;
  communityId: Hex;
  installationId: Hex;
  controller: Address;
  namespaceAuthorizationHash: Hex;
  namespaceAuthorizationRevision: bigint;
  evidenceHash: Hex;
}

export interface ScopeStateV4 {
  submitter: Address;
  grantSigner: Address;
  totalClaimLimit: bigint;
  totalClaims: bigint;
  revision: bigint;
  enabled: boolean;
  authorizationHash: Hex;
  namespaceAuthorizationHash: Hex;
  namespaceAuthorizationRevision: bigint;
}

export interface SharedV4SourceSelection {
  schema: "pirate.shared-registry-v5-preparation/1";
  protocolVersion: 5;
  chainId: V4ChainId;
  registry: Address;
  sourceCommit: string;
  sourceSha256: string;
  abiSha256: string;
  runtimeCodeHash: Hex;
}

export interface FreeClaimV4 {
  requestId: Hex;
  communityId: Hex;
  namespaceId: Hex;
  label: string;
  recipient: Address;
  generation: bigint;
  authorityRevision: bigint;
  policyRevision: bigint;
  scopeRevision: bigint;
  scopeAuthorizationHash: Hex;
  issuedAt: bigint;
  deadline: bigint;
  years_: number;
  maxCost: bigint;
}

export interface AuthorityStateV4 {
  tld: string;
  controller: Address;
  authorizationHash: Hex;
  evidenceHash: Hex;
  observedAt: bigint;
  validUntil: bigint;
  revision: bigint;
  bindingRevision: bigint;
  freshnessVersion: bigint;
  issuanceEnabled: boolean;
  paused: boolean;
  opened: boolean;
}

export interface SharedV4QuoteSnapshot {
  chainId: number;
  registry: Address;
  label: string;
  block: { tag: "safe"; number: bigint; hash: Hex; timestamp: bigint };
  authority: Omit<AuthorityStateV4, "tld">;
  externalValidUntil: { namespace: bigint; scope: bigint };
  scope: ScopeStateV4;
  paymentTokenDecimals: number;
  quote: {
    authorityRevision: bigint;
    policyRevision: bigint;
    scopeRevision: bigint;
    generation: bigint;
    status: number;
    reservedFor: Address;
    initialPrice: bigint;
    paidPrice: bigint;
    renewalToken: Address;
    annualRenewalPrice: bigint;
    royaltyBps: number;
    namespaceClaimsRemaining: bigint;
    scopeClaimsRemaining: bigint;
    minFreeLabelLength: number;
    issuanceEnabled: boolean;
    salesEnabled: boolean;
    scopeAuthorizationHash: Hex;
    authorityValidUntil: bigint;
  };
}

export interface SharedV4Timing {
  signingMarginSeconds: number;
  inclusionMarginSeconds: number;
}

export interface V4NamespaceContext {
  tld: string;
  namespaceId: Hex;
  source: SharedRegistrySourceV4;
  block: PinnedBlock;
  authority: AuthorityStateV4;
}

export interface V4NamespaceProofPort {
  verifyNamespace(context: V4NamespaceContext): Promise<{
    namespaceAuthorizationHash: Hex;
    validUntil: bigint;
    finish(): Promise<void>;
  }>;
}

export interface V4ScopeProofPort extends V4NamespaceProofPort {
  verifyScope(context: V4NamespaceContext & { authorization: ScopeAuthorizationV4 }): Promise<{
    evidenceHash: Hex;
    validUntil: bigint;
    finish(): Promise<void>;
  }>;
}

function assertSelectedSource(abi: Abi, source: SharedV4SourceSelection): void {
  requireV4(
    source.schema === "pirate.shared-registry-v5-preparation/1" &&
      source.protocolVersion === 5 &&
      (source.chainId === 31337 || source.chainId === 6343 || source.chainId === 4326),
    "v4_profile_required",
  );
  requireV4(
    /^[0-9a-f]{40}$/.test(source.sourceCommit) &&
      /^[0-9a-f]{64}$/.test(source.sourceSha256) &&
      /^[0-9a-f]{64}$/.test(source.abiSha256),
    "v4_profile_pin",
  );
  requireNonzeroAddress(source.registry, "v4_zero_address");
  requireNonzeroBytes32(source.runtimeCodeHash, "v4_invalid_digest");
  requireV4(
    createHash("sha256").update(JSON.stringify(abi)).digest("hex") === source.abiSha256,
    "v4_abi_pin",
  );
}

function abiTupleFields(abi: Abi, fnName: string, expectedNames: readonly string[], expectedInputCount?: number) {
  const fn = abi.find((item) => item.type === "function" && item.name === fnName);
  requireV4(fn?.type === "function", "v4_compiled_interface_required");
  if (expectedInputCount !== undefined) {
    requireV4(fn.inputs.length === expectedInputCount, "v4_compiled_interface_required");
  }
  const tuple = fn.inputs[0];
  requireV4(tuple?.type === "tuple" && "components" in tuple, "v4_compiled_interface_required");
  const fields = tuple.components.map((field) => ({ name: field.name ?? "", type: field.type }));
  requireV4(
    fields.map((field) => field.name).join(",") === expectedNames.join(",") &&
      fields.every((field) => ["bytes32", "address", "string", "uint64", "uint8", "uint256"].includes(field.type)),
    "v4_compiled_interface_required",
  );
  return fields;
}

function eip712Domain(source: SharedV4SourceSelection) {
  return {
    name: "Community Names",
    version: "5",
    chainId: source.chainId,
    verifyingContract: getAddress(source.registry),
  };
}

export function attestationTypedDataV5(
  abi: Abi,
  source: SharedV4SourceSelection,
  attestation: NamespaceAttestationV5,
) {
  assertSelectedSource(abi, source);
  const fields = abiTupleFields(
    abi,
    "attestationHash",
    [
      "action", "namespaceId", "controller", "authorizationHash", "evidenceHash",
      "observedAt", "validUntil", "submitBy", "checkerEpoch", "expectedRevision",
    ],
    1,
  );
  return {
    domain: eip712Domain(source),
    primaryType: "NamespaceAttestation" as const,
    types: { NamespaceAttestation: fields },
    message: {
      ...attestation,
      controller: getAddress(attestation.controller),
    },
  };
}

export function scopeAuthorizationTypedDataV4(
  abi: Abi,
  source: SharedV4SourceSelection,
  authorization: ScopeAuthorizationV4,
) {
  assertSelectedSource(abi, source);
  for (const digest of [
    authorization.namespaceId,
    authorization.communityId,
    authorization.installationId,
    authorization.namespaceAuthorizationHash,
    authorization.evidenceHash,
  ]) {
    requireNonzeroBytes32(digest, "v4_invalid_digest");
  }
  const fields = abiTupleFields(
    abi,
    "scopeAuthorizationHash",
    [
      "namespaceId", "communityId", "installationId", "controller",
      "namespaceAuthorizationHash", "namespaceAuthorizationRevision", "evidenceHash",
    ],
    1,
  );
  requireUint64(authorization.namespaceAuthorizationRevision, true, "v4_invalid_uint64");
  return {
    domain: eip712Domain(source),
    primaryType: "ScopeAuthorization" as const,
    types: { ScopeAuthorization: fields },
    message: {
      namespaceId: authorization.namespaceId,
      communityId: authorization.communityId,
      installationId: authorization.installationId,
      controller: requireNonzeroAddress(authorization.controller, "v4_zero_address"),
      namespaceAuthorizationHash: authorization.namespaceAuthorizationHash,
      namespaceAuthorizationRevision: authorization.namespaceAuthorizationRevision,
      evidenceHash: authorization.evidenceHash,
    },
  };
}

export function claimTypedDataV4(abi: Abi, source: SharedV4SourceSelection, claim: FreeClaimV4) {
  assertSelectedSource(abi, source);
  const fields = abiTupleFields(
    abi,
    "claimFreeName",
    [
      "requestId", "communityId", "namespaceId", "label", "recipient", "generation",
      "authorityRevision", "policyRevision", "scopeRevision", "scopeAuthorizationHash",
      "issuedAt", "deadline", "years_", "maxCost",
    ],
    2,
  );
  return {
    domain: eip712Domain(source),
    primaryType: "FreeClaim" as const,
    types: { FreeClaim: fields },
    message: { ...claim },
  };
}

export function prepareSharedClaimV4(
  abi: Abi,
  source: SharedV4SourceSelection,
  snapshot: SharedV4QuoteSnapshot,
  authorization: ScopeAuthorizationV4,
  input: { requestId: Hex; label: string; recipient: Address },
  now: bigint,
  timing: SharedV4Timing,
) {
  assertSelectedSource(abi, source);
  requireNonzeroBytes32(input.requestId, "v4_invalid_digest");
  requireCanonicalSharedLabel(input.label);
  requireCanonicalSharedLabel(snapshot.label);
  requireV4(input.label === snapshot.label, "v4_label_mismatch");
  const recipient = requireNonzeroAddress(input.recipient, "v4_zero_address");
  const { block, scope, quote, authority, externalValidUntil } = snapshot;
  requireNonzeroBytes32(block.hash, "v4_snapshot_binding");
  requireV4(
    snapshot.chainId === source.chainId &&
      getAddress(snapshot.registry) === getAddress(source.registry) &&
      block.tag === "safe" &&
      block.number >= 0n,
    "v4_snapshot_binding",
  );
  requireUint64(externalValidUntil.namespace, true, "v4_snapshot_binding");
  requireUint64(externalValidUntil.scope, true, "v4_snapshot_binding");
  requireUint64(now, false, "v4_clock");
  requireUint64(block.timestamp, false, "v4_clock");
  requireV4(now >= block.timestamp, "v4_clock");
  const authorizationHash = hashTypedData(scopeAuthorizationTypedDataV4(abi, source, authorization));
  requireNonzeroAddress(authority.controller, "v4_zero_address");
  for (const val of [authority.observedAt, authority.validUntil]) requireUint64(val);
  requireNonzeroBytes32(authority.evidenceHash, "v4_invalid_digest");
  for (const val of [
    scope.revision, scope.namespaceAuthorizationRevision, quote.generation,
    quote.authorityRevision, quote.policyRevision, authority.revision,
    authority.bindingRevision, authority.freshnessVersion,
  ]) {
    requireUint64(val, true);
  }
  const minLen = Number(quote.minFreeLabelLength);
  requireV4(Number.isInteger(minLen) && minLen >= 1 && minLen <= 63, "v4_policy");
  requireV4(visibleLengthV5(input.label) >= minLen, "invalid_label", `label shorter than minFreeLabelLength (${minLen})`);
  requireV4(
    authority.issuanceEnabled &&
      !authority.paused &&
      authority.validUntil > now &&
      externalValidUntil.namespace > now &&
      authority.observedAt <= block.timestamp &&
      authority.validUntil > authority.observedAt &&
      authority.validUntil - authority.observedAt <= MAX_AUTHORITY_LIFETIME,
    "authority_stale",
  );
  requireV4(scope.enabled && externalValidUntil.scope > now, "authority_stale");
  requireV4(
    scope.authorizationHash === authorizationHash &&
      quote.scopeAuthorizationHash === authorizationHash &&
      scope.namespaceAuthorizationHash === authorization.namespaceAuthorizationHash &&
      authority.authorizationHash === authorization.namespaceAuthorizationHash &&
      scope.namespaceAuthorizationRevision === authorization.namespaceAuthorizationRevision &&
      authority.revision === authorization.namespaceAuthorizationRevision &&
      quote.authorityRevision === authority.revision &&
      quote.scopeRevision === scope.revision &&
      quote.authorityValidUntil === authority.validUntil,
    "v4_scope_binding",
  );
  requireV4(
    requireNonzeroAddress(scope.submitter, "v4_roles") !== requireNonzeroAddress(scope.grantSigner, "v4_roles"),
    "v4_roles",
  );
  requireV4(
    scope.totalClaimLimit > scope.totalClaims &&
      quote.namespaceClaimsRemaining > 0n &&
      quote.scopeClaimsRemaining === scope.totalClaimLimit - scope.totalClaims,
    "budget_exhausted",
  );
  requireV4(quote.status === 0 || quote.status === 3, "name_taken", "label is already active or in grace");
  requireV4(
    quote.reservedFor === ZERO_ADDRESS || getAddress(quote.reservedFor) === recipient,
    "name_reserved",
    `label reserved for ${quote.reservedFor}`,
  );
  requireV4(quote.issuanceEnabled && quote.initialPrice === 0n, "not_free", "label is not free-eligible");
  requireNonzeroAddress(quote.renewalToken, "v4_renewal_terms");
  requireV4(quote.annualRenewalPrice >= 0n && quote.annualRenewalPrice < 1n << 128n, "v4_renewal_terms");
  const royaltyBps = Number(quote.royaltyBps);
  requireV4(Number.isInteger(royaltyBps) && royaltyBps >= 0 && royaltyBps <= 10_000, "v4_royalty_terms");
  const totalMargin = timing.signingMarginSeconds + timing.inclusionMarginSeconds;
  requireV4(
    Number.isSafeInteger(timing.signingMarginSeconds) &&
      timing.signingMarginSeconds > 0 &&
      Number.isSafeInteger(timing.inclusionMarginSeconds) &&
      timing.inclusionMarginSeconds > 0 &&
      totalMargin <= 900,
    "v4_timing",
  );
  const verifiedValidUntil = [authority.validUntil, externalValidUntil.namespace, externalValidUntil.scope].reduce(
    (min, value) => (value < min ? value : min),
  );
  const deadline = block.timestamp + 900n < verifiedValidUntil - 1n ? block.timestamp + 900n : verifiedValidUntil - 1n;
  requireV4(deadline - now >= BigInt(totalMargin), "v4_claim_window_insufficient");
  const claim: Readonly<FreeClaimV4> = Object.freeze({
    requestId: input.requestId,
    communityId: authorization.communityId,
    namespaceId: authorization.namespaceId,
    label: snapshot.label,
    recipient,
    generation: quote.generation,
    authorityRevision: quote.authorityRevision,
    policyRevision: quote.policyRevision,
    scopeRevision: scope.revision,
    scopeAuthorizationHash: authorizationHash,
    issuedAt: block.timestamp,
    deadline,
    years_: 1,
    maxCost: 0n,
  });
  const nameKey = sharedNameKeyFor(authorization.namespaceId, snapshot.label);
  const expectedTokenId = sharedTokenIdFor(nameKey, quote.generation);
  return Object.freeze({
    schema: "pirate.member-name-claim/5" as const,
    transactionReady: false as const,
    source: Object.freeze({ ...source }),
    authorization: Object.freeze({ ...authorization }),
    claim,
    nameKey,
    expectedTokenId,
    requestHash: hashTypedData(claimTypedDataV4(abi, source, claim)),
    quoteBlock: Object.freeze({ ...block }),
    renewalToken: getAddress(quote.renewalToken),
    annualRenewalPrice: quote.annualRenewalPrice,
    royaltyBps,
    authorityValidUntil: authority.validUntil,
    verifiedValidUntil,
    externalValidUntil: Object.freeze({ ...externalValidUntil }),
    grantSigner: getAddress(scope.grantSigner),
    submitter: getAddress(scope.submitter),
    timing: Object.freeze({ ...timing }),
    submitBy: deadline - BigInt(timing.inclusionMarginSeconds),
  });
}

export type PreparedSharedClaimV4 = ReturnType<typeof prepareSharedClaimV4>;

type VerifiedSource = Awaited<ReturnType<typeof verifySharedSourceV4>>;

function readV4<T>(v: VerifiedSource, method: string, args: readonly unknown[]): Promise<T> {
  return v.reader.read(v.source.registry, v.abi, method, args) as Promise<T>;
}

function assertBeforeExpiry(current: bigint, expiry: bigint): void {
  requireV4(typeof expiry === "bigint" && current < expiry, "authority_stale", "V4 proof expired");
}

async function resolutionNamespaceContext(v: VerifiedSource, tld: string, proofs: V4NamespaceProofPort) {
  const namespaceId = sharedNamespaceIdFor(tld);
  const authority = await readV4<AuthorityStateV4>(v, "authority", [namespaceId]);
  requireV4(authority.tld === tld, "namespace_mismatch", "registry namespace differs");
  requireV4(
    authority.revision > 0n && authority.bindingRevision > 0n && authority.authorizationHash !== ZERO_DIGEST,
    "authority_stale",
    "V5 namespace has never been attested",
  );
  const context: V4NamespaceContext = { tld, namespaceId, source: v.source, block: v.reader.block, authority };
  const proof = await proofs.verifyNamespace(structuredClone(context));
  requireV4(
    proof.namespaceAuthorizationHash === authority.authorizationHash && typeof proof.finish === "function",
    "namespace_mismatch",
    "external namespace delegation differs",
  );
  assertBeforeExpiry(v.checkTime(), proof.validUntil);
  return {
    context,
    proofValidUntil: proof.validUntil,
    async finish() {
      await proof.finish();
      assertBeforeExpiry(v.checkTime(), proof.validUntil);
    },
  };
}

export async function quoteScopeClaim(
  options: SharedV4SourceOptions,
  input: { tld: string; label: string; authorization: ScopeAuthorizationV4 },
  proofs: V4ScopeProofPort,
) {
  const { tld, label, authorization } = structuredClone(input);
  requireCanonicalSharedLabel(label);
  const namespaceId = sharedNamespaceIdFor(tld);
  requireV4(authorization.namespaceId === namespaceId, "namespace_mismatch", "scope names another namespace");
  const v = await verifySharedSourceV4(options);
  const ns = await resolutionNamespaceContext(v, tld, proofs);
  const { authority } = ns.context;
  requireV4(
    authority.issuanceEnabled &&
      !authority.paused &&
      authority.controller !== ZERO_ADDRESS &&
      authority.bindingRevision > 0n &&
      authority.freshnessVersion > 0n &&
      authority.evidenceHash !== ZERO_DIGEST &&
      authority.observedAt <= v.reader.block.timestamp &&
      authority.validUntil > authority.observedAt &&
      authority.validUntil - authority.observedAt <= MAX_AUTHORITY_LIFETIME,
    "authority_stale",
    "V5 namespace issuance authority unavailable",
  );
  assertBeforeExpiry(v.checkTime(), authority.validUntil);
  const [scope, quote, policy, authorizationHash, paymentTokenDecimals] = await Promise.all([
    readV4<ScopeStateV4>(v, "scope", [namespaceId, authorization.communityId]),
    readV4<SharedV4QuoteSnapshot["quote"]>(v, "quote", [namespaceId, authorization.communityId, label]),
    readV4<{ totalClaimLimit: bigint; totalClaims: bigint; revision: bigint; minFreeLabelLength: number; configured: boolean }>(
      v, "policy", [namespaceId],
    ),
    readV4<Hex>(v, "scopeAuthorizationHash", [authorization]),
    readVerifiedPaymentTokenDecimals(v.reader, v.source.constructor.paymentToken),
  ]);
  requireV4(
    authorizationHash !== ZERO_DIGEST &&
      authorizationHash === hashTypedData(scopeAuthorizationTypedDataV4(v.abi, v.preparationSource, authorization)) &&
      scope.authorizationHash === authorizationHash &&
      quote.scopeAuthorizationHash === authorizationHash &&
      authorization.namespaceAuthorizationHash === authority.authorizationHash &&
      scope.namespaceAuthorizationHash === authority.authorizationHash &&
      authorization.namespaceAuthorizationRevision === authority.revision &&
      scope.namespaceAuthorizationRevision === authority.revision &&
      quote.authorityRevision === authority.revision &&
      quote.scopeRevision === scope.revision &&
      quote.authorityValidUntil === authority.validUntil &&
      quote.policyRevision === policy.revision &&
      Number(quote.minFreeLabelLength) === Number(policy.minFreeLabelLength) &&
      quote.namespaceClaimsRemaining === policy.totalClaimLimit - policy.totalClaims &&
      quote.scopeClaimsRemaining === scope.totalClaimLimit - scope.totalClaims &&
      getAddress(quote.renewalToken) === v.source.constructor.paymentToken,
    "source_mismatch",
    "inconsistent V4 scope, policy or quote",
  );
  requireV4(policy.configured && scope.enabled && scope.revision > 0n, "authority_stale", "V4 scope unavailable");
  const scopeProof = await proofs.verifyScope(structuredClone({ ...ns.context, authorization }));
  requireV4(
    scopeProof.evidenceHash === authorization.evidenceHash && typeof scopeProof.finish === "function",
    "source_mismatch",
    "external scope proof mismatch",
  );
  assertBeforeExpiry(v.checkTime(), scopeProof.validUntil);
  await scopeProof.finish();
  await ns.finish();
  await v.finish();
  const observedAt = v.checkTime();
  const verifiedValidUntil = [authority.validUntil, ns.proofValidUntil, scopeProof.validUntil].reduce(
    (min, value) => (value < min ? value : min),
  );
  assertBeforeExpiry(observedAt, verifiedValidUntil);
  const snapshot: SharedV4QuoteSnapshot = {
    chainId: v.source.chainId,
    registry: v.source.registry,
    label,
    block: { ...v.reader.block, tag: "safe" },
    authority,
    externalValidUntil: { namespace: ns.proofValidUntil, scope: scopeProof.validUntil },
    scope: { ...scope, submitter: getAddress(scope.submitter), grantSigner: getAddress(scope.grantSigner) },
    paymentTokenDecimals,
    quote,
  };
  return {
    preparationSource: v.preparationSource,
    selectionSha256: v.selectionSha256,
    authorization,
    snapshot,
    observedAt,
    verifiedValidUntil,
  };
}

export async function resolveSharedNameV4(
  options: SharedV4SourceOptions,
  input: { name: string; dnsTypes?: DnsType[]; textKeys?: string[]; coinTypes?: bigint[] },
  proofs: V4NamespaceProofPort,
) {
  const { name, dnsTypes, textKeys, coinTypes } = structuredClone(input);
  requireV4(/^[a-zA-Z0-9.-]+$/.test(name), "label_invalid", "expected ASCII DNS name");
  const labels = (name.endsWith(".") ? name.slice(0, -1) : name).toLowerCase().split(".");
  requireV4(labels.length >= 2, "label_invalid", "name requires label and TLD");
  const tld = labels.at(-1)!;
  const label = labels.at(-2)!;
  const relative = labels.slice(0, -2).join(".");
  requireCanonicalTldLabel(tld);
  requireCanonicalSharedLabel(label);
  labels.slice(0, -2).forEach((part) => requireCanonicalTldLabel(part));
  const v = await verifySharedSourceV4(options);
  const ns = await resolutionNamespaceContext(v, tld, proofs);
  const { namespaceId } = ns.context;
  const [tokenId, generation, status] = await readV4<readonly [bigint, bigint, number]>(
    v, "currentToken", [namespaceId, label],
  );
  requireV4(status === 1 && generation > 0n, "not_active", "V4 name is inactive");
  requireV4(
    tokenId === sharedTokenIdFor(sharedNameKeyFor(namespaceId, label), generation),
    "identity_mismatch",
    "V4 token identity differs",
  );
  const [holder, expiry, tokenNamespace, recordVersion] = await Promise.all([
    readV4<Address>(v, "effectiveOwner", [tokenId]),
    readV4<bigint>(v, "expiresAt", [tokenId]),
    readV4<Hex>(v, "namespaceOf", [tokenId]),
    readV4<bigint>(v, "recordVersion", [tokenId]),
  ]);
  requireV4(tokenNamespace === namespaceId && getAddress(holder) !== ZERO_ADDRESS, "identity_mismatch");
  const dns: Partial<Record<DnsType, { ttl: number; values: (string | string[])[] }>> = {};
  for (const type of dnsTypes ?? DNS_TYPES) {
    const raw = await readV4<Hex>(v, "record", [tokenId, dnsKey(dnsRecordRelativeName(type, relative), RRTYPE[type])]);
    if (raw === "0x") continue;
    const set = decodeRRset(raw);
    dns[type] = { ttl: set.ttl, values: set.rdatas.map((val) => decodeRdata(type, val)) };
  }
  requireV4(!dns.CNAME || Object.keys(dns).length === 1, "record_malformed", "CNAME coexists with other records");
  const text: Record<string, string> = Object.create(null);
  for (const key of textKeys ?? []) {
    const raw = await readV4<Hex>(v, "record", [tokenId, textKey(key)]);
    if (raw !== "0x") text[key] = new TextDecoder("utf-8", { fatal: true }).decode(hexToBytes(raw));
  }
  const addr: Record<string, string> = {};
  for (const coin of coinTypes ?? [60n]) {
    const raw = await readV4<Hex>(v, "record", [tokenId, addrKey(coin)]);
    if (raw === "0x") continue;
    requireV4(
      (coin === 60n || (coin & 0x80000000n) !== 0n) && hexToBytes(raw).length === 20,
      "record_malformed",
      "unsupported or malformed address record",
    );
    addr[coin.toString()] = getAddress(raw);
  }
  await ns.finish();
  await v.finish();
  const now = v.checkTime();
  const usableUntil = expiry < ns.proofValidUntil ? expiry : ns.proofValidUntil;
  requireV4(now < usableUntil, "not_active", "V4 name or external proof expired during resolution");
  for (const set of Object.values(dns)) if (set) set.ttl = Math.min(set.ttl, Number(usableUntil - now));
  return {
    name: labels.join("."),
    usable: true as const,
    namespaceId,
    usableUntil,
    token: { tokenId, generation, holder: getAddress(holder), expiry, recordVersion },
    records: { dns, text, addr },
    source: v.selectionSha256,
    registry: v.source.registry,
    chainId: v.source.chainId,
    block: v.reader.block,
    authority: ns.context.authority,
  };
}

export interface ResolvedBatchEntryV4 {
  label: string;
  name: string;
  usableUntil: bigint;
  /** Remaining usable lifetime in seconds at the verified observation timestamp. */
  maxTtlSeconds: number;
  token: { tokenId: bigint; generation: bigint; holder: Address; expiry: bigint; recordVersion: bigint };
  records: {
    dns: Partial<Record<DnsType, { ttl: number; values: (string | string[])[] }>>;
    text: Record<string, string>;
    addr: Record<string, string>;
  };
}

/** Resolve a complete or partial set of labels in one namespace against ONE pinned safe block.
 * When `enumerateFromChain` is true (or `labels` is omitted), discovers every issued label
 * from canonical FreeNameClaimed / NameRegistered logs in bounded block chunks up to the pinned safe block. */
export async function resolveSharedNamesV4(
  options: SharedV4SourceOptions,
  input: {
    tld: string;
    labels?: readonly string[];
    enumerateFromChain?: boolean;
    /** Pre-discovered complete label set from the canonical holdings index (avoids deployment-to-head log rescan). */
    indexedLabels?: readonly string[];
    /** Saved index tip block number & hash; verified against the live chain BEFORE trusting `indexedLabels`. */
    indexedCursorBlock?: bigint;
    indexedCursorBlockHash?: Hex;
    /** When `indexedLabels` is verified against chain, scan only `[indexedDeltaFromBlock .. safeBlock]` to pick up
     * any brand-new names minted after the holdings index cursor without rescanning from deployment. */
    indexedDeltaFromBlock?: bigint;
    logChunkBlocks?: bigint;
    dnsTypes?: DnsType[];
    textKeys?: string[];
    coinTypes?: bigint[];
    /** Optional hook invoked after pinning the safe block and before reading label state (tests). */
    onAfterOpen?: (block: PinnedBlock) => Promise<void>;
  },
  proofs: V4NamespaceProofPort,
) {
  const tld = input.tld.toLowerCase().replace(/\.$/, "");
  requireCanonicalTldLabel(tld);
  const dnsTypes = input.dnsTypes ?? DNS_TYPES;
  const textKeys = input.textKeys ?? [];
  const coinTypes = input.coinTypes ?? [60n];

  const v = await verifySharedSourceV4(options);
  const ns = await resolutionNamespaceContext(v, tld, proofs);
  const { namespaceId } = ns.context;
  if (input.onAfterOpen) await input.onAfterOpen(v.reader.block);

  let useIndexedLabels = false;
  if (input.indexedLabels !== undefined) {
    if (input.indexedCursorBlock !== undefined && input.indexedCursorBlockHash !== undefined) {
      if (input.indexedCursorBlock <= v.reader.block.number) {
        if (input.indexedCursorBlock === v.reader.block.number) {
          useIndexedLabels =
            input.indexedCursorBlockHash.toLowerCase() === v.reader.block.hash.toLowerCase();
        } else {
          const liveHdr = (await v.reader.client.request({
            method: "eth_getBlockByNumber",
            params: [`0x${input.indexedCursorBlock.toString(16)}`, false],
          } as never)) as { hash?: string } | null;
          useIndexedLabels =
            liveHdr !== null &&
            typeof liveHdr.hash === "string" &&
            liveHdr.hash.toLowerCase() === input.indexedCursorBlockHash.toLowerCase();
        }
      }
    } else if (input.indexedCursorBlock === undefined && input.indexedCursorBlockHash === undefined) {
      useIndexedLabels = true;
    }
  }
  const enumerate = !useIndexedLabels && (input.enumerateFromChain ?? input.labels === undefined);
  let coveredLabels: string[];
  let coverage: "complete" | "partial";

  const scanIssuedLabelsInRange = async (startBlock: bigint, endBlock: bigint, into: Set<string>) => {
    if (startBlock > endBlock) return;
    const chunkSize = input.logChunkBlocks && input.logChunkBlocks > 0n ? input.logChunkBlocks : DEFAULT_LOG_SCAN_CHUNK_BLOCKS;
    const eventNames = ["FreeNameClaimed", "NameRegistered"] as const;
    for (const eventName of eventNames) {
      const eventAbi = v.abi.find((item) => item.type === "event" && item.name === eventName);
      requireV4(eventAbi?.type === "event", "abi_mismatch", `missing V5 event ${eventName}`);
      for (let fromBlock = startBlock; fromBlock <= endBlock; fromBlock += chunkSize) {
        const toBlock = fromBlock + chunkSize - 1n <= endBlock ? fromBlock + chunkSize - 1n : endBlock;
        const logs = await v.reader.client.getLogs({
          address: v.source.registry,
          event: eventAbi,
          args: { namespaceId },
          fromBlock,
          toBlock,
        });
        const parsed = parseEventLogs({ abi: v.abi, eventName, logs, strict: true }) as Array<{
          removed?: boolean;
          args?: { namespaceId?: Hex; label?: string };
        }>;
        for (const entry of parsed) {
          if (entry.removed) continue;
          if (entry.args?.namespaceId === namespaceId && typeof entry.args.label === "string") {
            into.add(entry.args.label.toLowerCase());
          }
        }
      }
    }
  };

  if (useIndexedLabels) {
    const unique = new Set<string>();
    for (const raw of input.indexedLabels!) {
      const normalized = raw.toLowerCase();
      requireCanonicalSharedLabel(normalized);
      unique.add(normalized);
    }
    if (input.indexedDeltaFromBlock !== undefined && input.indexedDeltaFromBlock <= v.reader.block.number) {
      await scanIssuedLabelsInRange(input.indexedDeltaFromBlock, v.reader.block.number, unique);
    }
    coveredLabels = Array.from(unique).sort();
    coverage = "complete";
  } else if (enumerate) {
    const startBlock = BigInt(v.source.deployment.blockNumber);
    const endBlock = v.reader.block.number;
    const discovered = new Set<string>();
    await scanIssuedLabelsInRange(startBlock, endBlock, discovered);
    coveredLabels = Array.from(discovered).sort();
    coverage = "complete";
  } else {
    const unique = new Set<string>();
    for (const raw of input.labels ?? []) {
      const normalized = raw.toLowerCase();
      requireCanonicalSharedLabel(normalized);
      unique.add(normalized);
    }
    coveredLabels = Array.from(unique).sort();
    coverage = "partial";
  }

  const activeEntries: ResolvedBatchEntryV4[] = [];
  for (const label of coveredLabels) {
    const [tokenId, generation, status] = await readV4<readonly [bigint, bigint, number]>(
      v, "currentToken", [namespaceId, label],
    );
    if (status !== 1 || generation === 0n) continue;
    requireV4(
      tokenId === sharedTokenIdFor(sharedNameKeyFor(namespaceId, label), generation),
      "identity_mismatch",
      "V4 token identity differs",
    );
    const [holder, expiry, tokenNamespace, recordVersion] = await Promise.all([
      readV4<Address>(v, "effectiveOwner", [tokenId]),
      readV4<bigint>(v, "expiresAt", [tokenId]),
      readV4<Hex>(v, "namespaceOf", [tokenId]),
      readV4<bigint>(v, "recordVersion", [tokenId]),
    ]);
    requireV4(tokenNamespace === namespaceId && getAddress(holder) !== ZERO_ADDRESS, "identity_mismatch");
    const dns: Partial<Record<DnsType, { ttl: number; values: (string | string[])[] }>> = {};
    for (const type of dnsTypes) {
      const raw = await readV4<Hex>(v, "record", [tokenId, dnsKey(dnsRecordRelativeName(type, ""), RRTYPE[type])]);
      if (raw === "0x") continue;
      const set = decodeRRset(raw);
      dns[type] = { ttl: set.ttl, values: set.rdatas.map((val) => decodeRdata(type, val)) };
    }
    requireV4(!dns.CNAME || Object.keys(dns).length === 1, "record_malformed", "CNAME coexists with other records");
    const text: Record<string, string> = Object.create(null);
    for (const key of textKeys) {
      const raw = await readV4<Hex>(v, "record", [tokenId, textKey(key)]);
      if (raw !== "0x") text[key] = new TextDecoder("utf-8", { fatal: true }).decode(hexToBytes(raw));
    }
    const addr: Record<string, string> = {};
    for (const coin of coinTypes) {
      const raw = await readV4<Hex>(v, "record", [tokenId, addrKey(coin)]);
      if (raw === "0x") continue;
      requireV4(
        (coin === 60n || (coin & 0x80000000n) !== 0n) && hexToBytes(raw).length === 20,
        "record_malformed",
        "unsupported or malformed address record",
      );
      addr[coin.toString()] = getAddress(raw);
    }
    const usableUntil = expiry < ns.proofValidUntil ? expiry : ns.proofValidUntil;
    activeEntries.push({
      label,
      name: `${label}.${tld}`,
      usableUntil,
      maxTtlSeconds: 0,
      token: { tokenId, generation, holder: getAddress(holder), expiry, recordVersion },
      records: { dns, text, addr },
    });
  }

  await ns.finish();
  await v.finish();
  const now = v.checkTime();
  const filtered: ResolvedBatchEntryV4[] = [];
  for (const entry of activeEntries) {
    if (now >= entry.usableUntil) continue;
    const remaining = Number(entry.usableUntil - now);
    entry.maxTtlSeconds = remaining;
    for (const set of Object.values(entry.records.dns)) {
      if (set) set.ttl = Math.min(set.ttl, remaining);
    }
    filtered.push(entry);
  }
  return {
    tld,
    namespaceId,
    source: v.selectionSha256,
    registry: v.source.registry,
    chainId: v.source.chainId,
    block: v.reader.block,
    authority: ns.context.authority,
    coverage,
    coveredLabels,
    activeEntries: filtered,
  };
}

export interface SharedV4RecoveryOriginal {
  selectionSha256: string;
  prepared: PreparedSharedClaimV4;
  signed?: {
    route: "direct";
    raw: TransactionSerialized;
    hash: Hex;
    sender: Address;
    nonce: number;
  };
}

interface ClaimEventArgs {
  namespaceId: Hex;
  communityId: Hex;
  requestId: Hex;
  requestHash: Hex;
  nameKey: Hex;
  label: string;
  tokenId: bigint;
  generation: bigint;
  recipient: Address;
  expiry: bigint;
  annualRenewalPrice: bigint;
  royaltyBps: number | bigint;
}

export async function reconcileSharedClaimV4(
  options: SharedV4SourceOptions,
  original: SharedV4RecoveryOriginal,
  authorizeRecovery: (original: SharedV4RecoveryOriginal) => Promise<void> = async () => {},
) {
  const saved = structuredClone(original);
  await authorizeRecovery(structuredClone(saved));
  const { prepared: op, signed } = saved;
  requireV4(op.schema === "pirate.member-name-claim/5" && op.transactionReady === false, "operation_version");
  requireV4(saved.selectionSha256 === options.expectedSourceSha256, "source_mismatch");
  const v = await verifySharedSourceV4(options);
  const { source, reader, abi } = v;
  const c = op.claim;
  requireV4(
    op.source.schema === v.preparationSource.schema &&
      op.source.protocolVersion === 5 &&
      op.source.sourceCommit === source.sourceCommit &&
      op.source.sourceSha256 === source.sourceSha256 &&
      op.source.abiSha256 === source.abiSha256 &&
      op.source.chainId === source.chainId &&
      getAddress(op.source.registry) === source.registry &&
      op.source.runtimeCodeHash === source.runtimeCodeHash &&
      getAddress(op.renewalToken) === source.constructor.paymentToken,
    "source_mismatch",
  );
  requireV4(
    c.communityId === op.authorization.communityId &&
      c.namespaceId === op.authorization.namespaceId &&
      c.authorityRevision === op.authorization.namespaceAuthorizationRevision &&
      c.scopeAuthorizationHash === hashTypedData(scopeAuthorizationTypedDataV4(abi, v.preparationSource, op.authorization)) &&
      op.requestHash === hashTypedData(claimTypedDataV4(abi, v.preparationSource, c)),
    "digest_mismatch",
  );
  const nameKey = sharedNameKeyFor(c.namespaceId, c.label);
  const tokenId = sharedTokenIdFor(nameKey, c.generation);
  if (signed) {
    requireV4(keccak256(signed.raw) === signed.hash, "digest_mismatch");
    const tx = parseTransaction(signed.raw);
    requireV4(
      tx.chainId === source.chainId &&
        tx.to != null &&
        getAddress(tx.to) === source.registry &&
        (tx.value ?? 0n) === 0n &&
        tx.nonce === signed.nonce &&
        tx.data !== undefined &&
        getAddress(await recoverTransactionAddress({ serializedTransaction: signed.raw })) === getAddress(signed.sender),
      "digest_mismatch",
    );
    const call = decodeFunctionData({ abi, data: tx.data });
    requireV4(call.functionName === "claimFreeName" && call.args?.length === 2, "digest_mismatch");
    const [claimArg, grantSig] = call.args as readonly [FreeClaimV4, Hex];
    requireV4(
      hashTypedData(claimTypedDataV4(abi, v.preparationSource, claimArg)) === op.requestHash &&
        encodeFunctionData({ abi, functionName: "claimFreeName", args: [c, grantSig] }) === tx.data,
      "digest_mismatch",
    );
  }
  const recorded = await readV4<{ requestHash: Hex; tokenId: bigint; blockNumber: bigint }>(
    v, "claimReceipt", [c.namespaceId, c.communityId, c.requestId],
  );
  const provenance = {
    observedBlock: reader.block,
    selectionSha256: v.selectionSha256,
    registry: source.registry,
    chainId: source.chainId,
    requestHash: op.requestHash,
    expectedTransactionHash: signed?.hash,
    automaticReissueAllowed: false as const,
  };
  if (recorded.requestHash === ZERO_DIGEST) {
    requireV4(recorded.tokenId === 0n && recorded.blockNumber === 0n, "receipt_mismatch");
    await v.finish();
    return {
      ...provenance,
      state: reader.block.timestamp > c.deadline ? ("expired-unconsumed" as const) : ("pending" as const),
      reason: "no_canonical_claim_receipt" as const,
    };
  }
  requireV4(recorded.requestHash === op.requestHash && recorded.tokenId === tokenId, "receipt_conflict");
  requireV4(
    recorded.blockNumber >= BigInt(source.deployment.blockNumber) && recorded.blockNumber <= reader.block.number,
    "receipt_unconfirmed",
  );
  requireV4((await readV4<Hex>(v, "namespaceOf", [tokenId])) === c.namespaceId, "receipt_mismatch");
  const claimBlock = await reader.client.getBlock({ blockNumber: recorded.blockNumber });
  requireV4(
    claimBlock.number === recorded.blockNumber &&
      claimBlock.hash !== null &&
      claimBlock.timestamp >= c.issuedAt &&
      claimBlock.timestamp <= c.deadline,
    "receipt_reorg",
  );
  const entry = abi.find((item) => item.type === "event" && item.name === "FreeNameClaimed");
  requireV4(entry?.type === "event", "abi_mismatch");
  const logs = await reader.client.getLogs({
    address: source.registry,
    blockHash: claimBlock.hash,
    event: entry,
    args: { namespaceId: c.namespaceId, communityId: c.communityId, requestId: c.requestId },
  });
  const events = parseEventLogs({ abi, eventName: "FreeNameClaimed", logs, strict: true })
    .map((event) => ({ event, args: event.args as ClaimEventArgs | undefined }))
    .filter(({ args }) => args?.communityId === c.communityId && args?.requestId === c.requestId);
  requireV4(events.length === 1, "receipt_ambiguous");
  const { event, args } = events[0]!;
  requireV4(
    args !== undefined &&
      !event.removed &&
      getAddress(event.address) === source.registry &&
      event.blockHash === claimBlock.hash &&
      event.blockNumber === claimBlock.number &&
      event.transactionHash !== null &&
      typeof event.logIndex === "number" &&
      args.namespaceId === c.namespaceId &&
      args.requestHash === op.requestHash &&
      args.nameKey === nameKey &&
      args.tokenId === tokenId &&
      args.generation === c.generation &&
      args.label === c.label &&
      getAddress(args.recipient) === getAddress(c.recipient) &&
      args.expiry === claimBlock.timestamp + 365n * 24n * 60n * 60n &&
      args.annualRenewalPrice === op.annualRenewalPrice &&
      Number(args.royaltyBps) === Number(op.royaltyBps),
    "receipt_mismatch",
  );
  const receipt = await reader.client.getTransactionReceipt({ hash: event.transactionHash });
  requireV4(
    receipt.status === "success" &&
      receipt.transactionHash === event.transactionHash &&
      receipt.blockHash === claimBlock.hash &&
      receipt.blockNumber === claimBlock.number,
    "receipt_reorg",
  );
  const canonical = await reader.client.getBlock({ blockNumber: recorded.blockNumber });
  requireV4(
    canonical.number === claimBlock.number &&
      canonical.hash === claimBlock.hash &&
      canonical.timestamp === claimBlock.timestamp,
    "receipt_reorg",
  );
  await v.finish();
  return {
    ...provenance,
    state: "consumed" as const,
    transactionHash: receipt.transactionHash,
    transactionHashChanged: signed !== undefined && signed.hash !== receipt.transactionHash,
    original: {
      tokenId,
      generation: c.generation,
      recipient: getAddress(c.recipient),
      expiry: args.expiry,
      annualRenewalPrice: args.annualRenewalPrice,
      royaltyBps: Number(args.royaltyBps),
      renewalToken: source.constructor.paymentToken,
    },
    claimBlock: { number: recorded.blockNumber, hash: claimBlock.hash },
    resolutionEligibility: "not-checked" as const,
  };
}
