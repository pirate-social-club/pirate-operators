import { NameControlClockSkew } from "../../../packages/community/name-control-clock.ts";
import type { Hex } from "viem";
import { normalize } from "viem/ens";
import {
  canonicalPublicKeyIdentity,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../../../deploy/linux/installed-records.ts";
import {
  bytes32,
  canonical,
  CommunityError,
  exact,
  hashJson,
  insist,
  integer,
  object,
  publicId,
  text,
} from "../../../packages/community/common.ts";
import type { HostedPolicy } from "../../../packages/community/hosted-enrollment.ts";
import {
  address,
  httpsOrigin,
} from "../../../packages/community/manifest-core.ts";
import { canonicalHostedHnsName } from "../../../packages/community/hosted-hns-name.ts";
import { directoryInstanceId } from "../../../packages/community/shared-identity.ts";
import { normalizeHostname } from "./web2-dns-setup.ts";
import type { Journal, SelectionInput } from "./web2-journal.ts";

export interface CommunityAddress {
  kind: "ens" | "hns";
  name: string;
}

function communityAddressFrom(value: unknown): CommunityAddress {
  const row = object(value);
  exact(row, ["kind", "name"]);
  try {
    const name = text(row.name, 63); // Also used as the default app label.
    if (row.kind === "hns")
      return { kind: "hns", name: canonicalHostedHnsName(name) };
    if (row.kind === "ens" && name.endsWith(".eth") && normalize(name) === name)
      return { kind: "ens", name };
  } catch {
    /* Invalid address. */
  }
  throw new CommunityError("web2_community_address_invalid");
}

/** Both authorities sign the same operationId = hashJson(binding). The host
 * identity is private to setup. Only the Directory identity goes in the app. */
export interface OriginBinding {
  schema: "pirate.community-origin-binding/1";
  communityAddress: CommunityAddress;
  displayName: string;
  controller: Hex;
  publisher: Hex;
  hostInstallationId: string;
  installationId: Hex;
  communityKey: Hex;
  communityId: Hex;
  policyHash: Hex;
  zone: string;
  issuerKeyHash: string;
}
type Verification = SignedRecord<{
  schema: "pirate.verified-community-name/1";
  operationId: Hex;
  evidenceDigest: Hex;
  verifiedAt: number;
  expiresAt: number;
}>;
type Allocation = SignedRecord<{
  schema: "pirate.allocated-community-origin/1";
  operationId: Hex;
  origin: string;
}>;

export interface HostedOriginPorts {
  /** When Linux has already signed the ingress, only that exact origin may enroll. */
  expectedOrigin?: string;
  verifier: {
    trust: TrustAnchor;
    kinds: readonly CommunityAddress["kind"][];
    /** Read-only check of current controller authority over this exact name.
     * Times are Unix seconds. Refuse unresolved, expired or revoked control. */
    verify(binding: OriginBinding, signal: AbortSignal): Promise<Verification>;
  };
  issuer: {
    trust: TrustAnchor;
    zone: string;
    /** Verify the proof independently. Atomically reserve a permanent unique
     * direct child of zone keyed by operationId. A retry (even with renewed
     * proof) must recover the same reservation, never replace or reassign it. */
    allocate(
      binding: OriginBinding,
      proof: Verification,
      signal: AbortSignal,
    ): Promise<Allocation>;
  };
}
export interface HostedOriginOriginal {
  binding: OriginBinding;
  verification: Verification;
  allocation: Allocation | null;
}

// Capture trust, the selected zone and the method receivers before any await.
// An adapter must not be able to swap the verifier or keys mid-operation.
export function ownHostedOriginPorts(
  ports?: HostedOriginPorts,
): HostedOriginPorts | undefined {
  if (!ports?.issuer || !ports.verifier) return undefined;
  const { issuer, verifier } = ports;
  return {
    expectedOrigin: ports.expectedOrigin,
    issuer: {
      zone: issuer.zone,
      trust: structuredClone(issuer.trust),
      allocate: issuer.allocate?.bind(issuer),
    },
    verifier: {
      kinds: structuredClone(verifier.kinds),
      trust: structuredClone(verifier.trust),
      verify: verifier.verify?.bind(verifier),
    },
  };
}

function directChild(origin: string, zone: string) {
  try {
    const url = new URL(httpsOrigin(origin));
    const [label, ...suffix] = url.hostname.split(".");
    return Boolean(label && !url.port &&
      normalizeHostname(url.hostname) === url.hostname &&
      suffix.join(".") === zone);
  } catch {
    return false;
  }
}

export function requireHostedOriginPorts(
  ports: HostedOriginPorts | undefined,
  kind: CommunityAddress["kind"],
) {
  insist(
    ports?.issuer?.trust && typeof ports.issuer.allocate === "function",
    "web2_origin_issuer_unavailable",
    503,
  );
  insist(
    ports.verifier?.trust &&
      typeof ports.verifier.verify === "function" &&
      Array.isArray(ports.verifier.kinds) &&
      ports.verifier.kinds.includes(kind),
    "web2_name_verifier_unavailable",
    503,
  );
  insist(
    text(ports.issuer.trust.keyId, 256).trim() &&
      text(ports.verifier.trust.keyId, 256).trim(),
    "web2_origin_issuer_unavailable",
    503,
  );
  const zone = text(ports.issuer.zone, 251);
  insist(
    normalizeHostname(zone) === zone &&
      (ports.expectedOrigin === undefined || directChild(ports.expectedOrigin, zone)) &&
      !/(^|\.)(eth|eth\.limo|localhost|local|[0-9]+)$/.test(zone),
    "web2_origin_zone_invalid",
    503,
  );
  try {
    canonicalPublicKeyIdentity(ports.issuer.trust);
    canonicalPublicKeyIdentity(ports.verifier.trust);
  } catch {
    throw new CommunityError("web2_origin_issuer_unavailable", 503);
  }
  return ports;
}

function checkProof(
  proof: Verification,
  binding: OriginBinding,
  ports: HostedOriginPorts,
  policy: HostedPolicy,
  now: number,
  fresh: boolean,
) {
  let verifiedAt: number;
  try {
    exact(object(proof), ["schema", "keyId", "body", "signature"]);
    const v = verifyRecord(proof, ports.verifier.trust);
    exact(object(v), [
      "schema",
      "operationId",
      "evidenceDigest",
      "verifiedAt",
      "expiresAt",
    ]);
    bytes32(v.evidenceDigest);
    integer(now, 1, Number.MAX_SAFE_INTEGER);
    verifiedAt = integer(v.verifiedAt, 1, Number.MAX_SAFE_INTEGER);
    integer(
      v.expiresAt,
      v.verifiedAt + 1,
      v.verifiedAt + policy.challengeSeconds,
    );
    insist(
      v.schema === "pirate.verified-community-name/1" &&
        v.operationId === hashJson(binding) &&
        (!fresh || v.expiresAt > now),
      "web2_name_verification_invalid",
    );
  } catch {
    throw new CommunityError("web2_name_verification_invalid", 409);
  }
  if (verifiedAt > now) throw new CommunityError("web2_name_clock_skew", 503);
}

function checkAllocation(
  record: Allocation,
  binding: OriginBinding,
  ports: HostedOriginPorts,
) {
  try {
    exact(object(record), ["schema", "keyId", "body", "signature"]);
    const a = verifyRecord(record, ports.issuer.trust);
    exact(object(a), ["schema", "operationId", "origin"]);
    insist(
      a.schema === "pirate.allocated-community-origin/1" &&
        a.operationId === hashJson(binding) &&
        (ports.expectedOrigin === undefined || a.origin === ports.expectedOrigin) &&
        directChild(a.origin, binding.zone),
      "web2_origin_allocation_invalid",
    );
    return a.origin;
  } catch {
    throw new CommunityError("web2_origin_allocation_invalid", 409);
  }
}

// Reopen without contacting either service. Expiry blocks new setup effects,
// but must never discard an original or prevent a read-only status check.
export function checkHostedOriginal(
  journal: Journal,
  policy: HostedPolicy,
  hostId: string | undefined,
  ports: HostedOriginPorts | undefined,
  now: number,
) {
  const original = journal.hostedOrigin;
  if (!original) {
    // A pending ordinary prepare always has a plan. Losing a reservation
    // before the plan exists must not reopen fresh allocation.
    insist(
      journal.pending !== "prepare" || journal.plan,
      "web2_original_changed",
    );
    return;
  }
  const configured = requireHostedOriginPorts(ports, original.binding.communityAddress.kind);
  exact(object(original), ["binding", "verification", "allocation"]);
  const b = original.binding;
  exact(object(b), [
    "schema",
    "communityAddress",
    "displayName",
    "controller",
    "publisher",
    "hostInstallationId",
    "installationId",
    "communityKey",
    "communityId",
    "policyHash",
    "zone",
    "issuerKeyHash",
  ]);
  communityAddressFrom(b.communityAddress);
  insist(text(b.displayName, 63).trim(), "web2_original_changed");
  address(b.controller);
  address(b.publisher);
  bytes32(b.installationId);
  insist(
    b.schema === "pirate.community-origin-binding/1" &&
      b.displayName === (journal.identity?.name ?? b.communityAddress.name) &&
      b.controller !== b.publisher &&
      hostId &&
      b.hostInstallationId === hostId &&
      b.policyHash === journal.policyHash &&
      b.communityId ===
        directoryInstanceId(policy.deployment.chainId, b.communityKey) &&
      b.zone === configured.issuer.zone &&
      b.issuerKeyHash === canonicalPublicKeyIdentity(configured.issuer.trust),
    "web2_original_changed",
  );
  checkProof(original.verification, b, configured, policy, now, false);
  const origin =
    original.allocation === null
      ? null
      : checkAllocation(original.allocation, b, configured);
  if (journal.plan) {
    insist(
      origin &&
        journal.request?.originOperationId === hashJson(b) &&
        journal.request.name === b.displayName &&
        journal.request.origin === origin &&
        journal.request.controller === b.controller &&
        journal.request.publisher === b.publisher &&
        journal.plan.profile.installationId === b.installationId &&
        journal.plan.profile.communityKey === b.communityKey,
      "web2_original_changed",
    );
  } else insist(journal.pending === "prepare", "web2_original_changed");
}

async function call<T>(
  work: (signal: AbortSignal) => Promise<T>,
  code: string,
) {
  const signal = AbortSignal.timeout(10000);
  try {
    const result = await Promise.race([
      work(signal),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      ),
    ]);
    return structuredClone(result);
  } catch (error) {
    if (error instanceof CommunityError) {
      if (code === "web2_name_verifier_unavailable" && error instanceof NameControlClockSkew)
        throw new CommunityError("web2_name_clock_skew", 503);
      if (code === "web2_name_verifier_unavailable" && error.code === "name_control_not_confirmed")
        throw new CommunityError("web2_name_verification_invalid", 409);
      if (code === "web2_origin_issuer_unavailable" && error.code === "origin_already_reserved" && error.status === 409)
        throw new CommunityError("web2_origin_already_reserved", 409);
    }
    throw new CommunityError(code, 503);
  }
}

export function hostedOriginSetup(
  journal: Journal,
  save: () => Promise<void>,
  policy: HostedPolicy,
  clock: () => number,
  ports: HostedOriginPorts | undefined,
  hostId: string | undefined,
  communityKey: Hex | undefined,
) {
  const supported = (["ens", "hns"] as const).filter((kind) => {
    if (!hostId?.trim() || hostId.length > 256) return false;
    try {
      requireHostedOriginPorts(ports, kind);
      return true;
    } catch {
      return false;
    }
  });

  // Check capability before any custody, chain or allocation work.
  function select(value: unknown) {
    const choice = communityAddressFrom(value);
    requireHostedOriginPorts(ports, choice.kind);
    insist(
      hostId && text(hostId, 256).trim(),
      "web2_host_identity_required",
      503,
    );
    const retained = journal.hostedOrigin?.binding.communityAddress;
    insist(
      !retained || canonical(choice) === canonical(retained),
      "web2_original_selection_changed",
      409,
    );
    return choice;
  }

  async function verify(binding: OriginBinding) {
    const configured = requireHostedOriginPorts(ports, binding.communityAddress.kind);
    const proof = await call(
      (signal) => configured.verifier.verify(structuredClone(binding), signal),
      "web2_name_verifier_unavailable",
    );
    checkProof(proof, binding, configured, policy, clock(), true);
    return proof;
  }

  async function requireCurrent() {
    const original = journal.hostedOrigin;
    if (!original) return;
    const { binding, verification } = original;
    if (verification.body.expiresAt <= clock()) {
      original.verification = await verify(binding);
      await save();
    }
    checkProof(
      original.verification,
      binding,
      requireHostedOriginPorts(ports, binding.communityAddress.kind),
      policy,
      clock(),
      true,
    );
  }

  async function prepare(
    communityAddress: CommunityAddress,
    roles: Pick<SelectionInput, "controller" | "publisher">,
    displayName = communityAddress.name,
  ): Promise<SelectionInput> {
    const configured = requireHostedOriginPorts(ports, communityAddress.kind);
    insist(text(displayName, 63).trim(), "web2_community_address_invalid");
    insist(
      hostId && text(hostId, 256).trim(),
      "web2_host_identity_required",
      503,
    );
    if (!journal.hostedOrigin) {
      const key = communityKey ?? publicId();
      const binding: OriginBinding = {
        schema: "pirate.community-origin-binding/1",
        communityAddress,
        displayName,
        ...roles,
        hostInstallationId: hostId,
        installationId: publicId(),
        communityKey: key,
        communityId: directoryInstanceId(policy.deployment.chainId, key),
        policyHash: journal.policyHash,
        zone: configured.issuer.zone,
        issuerKeyHash: canonicalPublicKeyIdentity(configured.issuer.trust),
      };
      const verification = await verify(binding);
      journal.hostedOrigin = { binding, verification, allocation: null };
      journal.pending = "prepare";
      journal.phase = "pending";
      journal.revision++;
    }
    const original = journal.hostedOrigin;
    const { binding } = original;
    insist(
      displayName === binding.displayName &&
        roles.controller === binding.controller &&
        roles.publisher === binding.publisher,
      "web2_original_selection_changed",
      409,
    );
    await requireCurrent();
    if (!original.allocation) {
      // Fence even an ambiguous previous save before a potentially effectful retry.
      await save();
      const allocation = await call(
        (signal) =>
          configured.issuer.allocate(
            structuredClone(binding),
            structuredClone(original.verification),
            signal,
          ),
        "web2_origin_issuer_unavailable",
      ).catch((error: unknown) => {
        // A definitive refusal precedes enrollment. Leave the approved identity
        // intact and let the outer action save the editable selection again.
        if (error instanceof CommunityError && error.code === "web2_origin_already_reserved" && !journal.request) {
          delete journal.hostedOrigin;
          journal.pending = null;
          journal.phase = "empty";
        }
        throw error;
      });
      checkAllocation(allocation, binding, configured);
      original.allocation = allocation;
      await save();
      await requireCurrent();
    }
    return {
      ...roles,
      name: displayName,
      origin: checkAllocation(original.allocation, binding, configured),
    };
  }
  return { select, prepare, requireCurrent, supported };
}
