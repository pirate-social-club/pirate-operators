import type { Hex } from "viem";
import { normalize } from "viem/ens";
import { NameControlClockSkew } from "../packages/community/name-control-clock.ts";
import {
  type CommunityAddress,
  type HostedOriginOriginal,
  type HostedOriginPorts,
  type OriginBinding,
} from "../apps/community-wizard/server/web2-hosted-origin.ts";
import { normalizeHostname } from "../apps/community-wizard/server/web2-dns-setup.ts";
import {
  assertIndependentTrustAnchors,
  canonicalPublicKeyIdentity,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import {
  CommunityError,
  bytes32,
  canonical,
  exact,
  hashJson,
  insist,
  integer,
  object,
  publicId,
  text,
} from "../packages/community/common.ts";
import {
  ownPolicy,
  policyHash,
  type HostedPolicy,
} from "../packages/community/hosted-enrollment.ts";
import { address } from "../packages/community/manifest-core.ts";
import {
  canonicalHostedHnsName,
  isDottedHostedHnsName,
} from "../packages/community/hosted-hns-name.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";

// Service configuration only. Resolve installation from the authenticated
// host registry before constructing either port, never from a Wizard request.
export interface OriginScope {
  policy: HostedPolicy;
  zone: string;
  installation: { id: string; trust: TrustAnchor };
  issuer: TrustAnchor;
  verifier: TrustAnchor;
  authorities: Partial<Record<CommunityAddress["kind"], TrustAnchor>>;
}

export function originScope(input: OriginScope) {
  const scope = structuredClone(input);
  const { installation, issuer, verifier, authorities, zone } = scope;
  const policy = ownPolicy(scope.policy);
  const expectedPolicy = policyHash(policy);
  const kinds = (["ens", "hns"] as const).filter((k) =>
    Object.hasOwn(authorities, k),
  );
  insist(
    kinds.length &&
      text(installation.id, 256).trim() &&
      normalizeHostname(zone) === zone &&
      zone.length <= 210 &&
      !/(^|\.)(eth|eth\.limo|localhost|local|[0-9]+)$/.test(zone) &&
      new URL("https://" + zone).hostname === zone,
    "invalid_origin_scope",
  );
  const anchors = [
    issuer,
    verifier,
    installation.trust,
    ...kinds.map((k) => authorities[k]!),
  ];
  for (const [i, anchor] of anchors.entries()) {
    insist(text(anchor.keyId, 256).trim(), "invalid_origin_key");
    for (const previous of anchors.slice(0, i))
      assertIndependentTrustAnchors(previous, anchor);
  }
  const issuerKeyHash = canonicalPublicKeyIdentity(issuer);
  function operation(b: OriginBinding) {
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
    exact(object(b.communityAddress), ["kind", "name"]);
    const { kind, name } = b.communityAddress;
    insist(
      kinds.includes(kind) &&
        text(name, 63) &&
        (kind === "hns"
          ? canonicalHostedHnsName(name) === name
          : name.endsWith(".eth") && normalize(name) === name),
      "invalid_community_address",
    );
    insist(
      b.schema === "pirate.community-origin-binding/1" &&
        text(b.displayName, 63).trim() &&
        address(b.controller) !== address(b.publisher) &&
        b.hostInstallationId === installation.id &&
        bytes32(b.installationId) &&
        b.communityId ===
          directoryInstanceId(
            policy.deployment.chainId,
            bytes32(b.communityKey),
          ) &&
        b.policyHash === expectedPolicy &&
        b.zone === zone &&
        b.issuerKeyHash === issuerKeyHash,
      "invalid_origin_binding",
    );
    return hashJson(b);
  }
  return { scope, kinds, operation };
}

export function verifiedBody<T>(record: SignedRecord<T>, trust: TrustAnchor) {
  exact(object(record), ["schema", "keyId", "body", "signature"]);
  return verifyRecord(record, trust);
}

export function checkWindow(
  start: number,
  end: number,
  now: number,
  max: number,
) {
  integer(now, 1, Number.MAX_SAFE_INTEGER);
  integer(start, 1, now);
  integer(end, now + 1, start + max);
}

interface NameQuery {
  communityAddress: CommunityAddress;
  operationId: Hex;
  nonce: Hex;
}

// The pinned source must resolve effective control independently, including
// delegation, expiry and revocation. It receives no proposed controller.
export interface NameControl extends NameQuery {
  schema: "pirate.name-control/1";
  controller: Hex;
  active: boolean;
  observedAt: number;
  expiresAt: number;
}

export interface HnsChildNameControlAttestation {
  method: "hns-dnssec-txt";
  dnssecValidated: true;
  txtOwner: string;
  txtValue: string;
}

export interface HnsChildNameControl extends NameQuery {
  schema: "pirate.hns-child-name-control/1";
  controller: Hex;
  active: boolean;
  observedAt: number;
  expiresAt: number;
  attestation: HnsChildNameControlAttestation;
}

export type ObservedNameControl = NameControl | HnsChildNameControl;

type Verification = HostedOriginOriginal["verification"];
export function createHostedNameVerifier({
  scope: input,
  clock,
  observe,
  sign,
}: {
  scope: OriginScope;
  clock: () => number;
  observe: (
    query: NameQuery,
    signal: AbortSignal,
  ) => Promise<SignedRecord<ObservedNameControl>>;
  sign: (body: Verification["body"]) => Verification;
}): HostedOriginPorts["verifier"] {
  const { scope, kinds, operation } = originScope(input);
  return {
    trust: structuredClone(scope.verifier),
    kinds: [...kinds],
    async verify(binding, signal) {
      signal.throwIfAborted();
      const b = structuredClone(binding);
      const operationId = operation(b);
      const query = {
        communityAddress: b.communityAddress,
        operationId,
        nonce: publicId(),
      };
      const record = structuredClone(
        await observe(structuredClone(query), signal),
      );
      signal.throwIfAborted();
      const grant = verifiedBody(
        record,
        scope.authorities[b.communityAddress.kind]!,
      );
      const dottedHns =
        b.communityAddress.kind === "hns" &&
        isDottedHostedHnsName(b.communityAddress.name);
      try {
        if (dottedHns) {
          exact(object(grant), [
            "schema",
            "communityAddress",
            "controller",
            "active",
            "nonce",
            "operationId",
            "observedAt",
            "expiresAt",
            "attestation",
          ]);
          const attestation = object(
            (grant as HnsChildNameControl).attestation,
          );
          exact(attestation, [
            "method",
            "dnssecValidated",
            "txtOwner",
            "txtValue",
          ]);
          insist(
            grant.schema === "pirate.hns-child-name-control/1" &&
              attestation.method === "hns-dnssec-txt" &&
              attestation.dnssecValidated === true &&
              attestation.txtOwner ===
                `_pirate-control.${b.communityAddress.name}` &&
              attestation.txtValue ===
                `pirate-hns-controller=${b.controller.toLowerCase()}`,
            "name_control_not_confirmed",
          );
        } else {
          exact(object(grant), [
            "schema",
            "communityAddress",
            "controller",
            "active",
            "nonce",
            "operationId",
            "observedAt",
            "expiresAt",
          ]);
          insist(
            grant.schema === "pirate.name-control/1",
            "name_control_not_confirmed",
          );
        }
        insist(
          grant.active === true &&
            grant.nonce === query.nonce &&
            grant.operationId === operationId &&
            grant.controller === b.controller &&
            canonical(grant.communityAddress) === canonical(b.communityAddress),
          "name_control_not_confirmed",
        );
      } catch {
        throw new CommunityError("name_control_not_confirmed", 409);
      }
      let now: number;
      try {
        now = integer(clock(), 1, Number.MAX_SAFE_INTEGER);
        integer(grant.observedAt, 1, Number.MAX_SAFE_INTEGER);
        integer(
          grant.expiresAt,
          Math.max(now, grant.observedAt) + 1,
          grant.observedAt + scope.policy.challengeSeconds,
        );
      } catch {
        throw new CommunityError("name_control_not_confirmed", 409);
      }
      if (grant.observedAt > now) throw new NameControlClockSkew();
      const body: Verification["body"] = {
        schema: "pirate.verified-community-name/1",
        operationId,
        evidenceDigest: hashJson(record),
        verifiedAt: grant.observedAt,
        expiresAt: grant.expiresAt,
      };
      const proof = structuredClone(sign(structuredClone(body)));
      insist(
        canonical(verifiedBody(proof, scope.verifier)) === canonical(body),
        "name_receipt_changed",
      );
      return proof;
    },
  };
}
