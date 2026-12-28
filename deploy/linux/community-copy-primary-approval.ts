/** Verifies the latest committed primary Handshake approval purely from the
 * bytes captured in a community copy. Never reads the live filesystem, repairs
 * source files, falls back to an older sequence, or expands registrar trust. */
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { exact, object } from "../../packages/community/common.ts";
import { hash, rawDigest } from "./backend-state.ts";
import { BACKEND } from "./community-copy-checks.ts";
import type { HnsRedirectTls } from "./hns-redirect-entrance.ts";
import { canonicalDigest, verifyRecord, type SignedRecord } from "./installed-records.ts";
import {
  primaryIdentity, primaryPlacement, requireRegistrarPins, type PrimaryIdentity, type PrimaryPlacement,
} from "./primary-admission.ts";
import { canonicalProfile } from "./profile-canonical.ts";
import { policyPrimary } from "./shared-ingress.ts";
import type { Web2HostIssuerPublic } from "./web2-host-issuer.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";

export const PRIMARY_APPROVAL_CURRENT = "state/wizard/primary-approval.json";
export const PRIMARY_APPROVAL_MAX_BYTES = 8192;
const PRIMARY_APPROVAL_DONE_BYTES = 64;
const NUMBERED = /^state\/wizard\/primary-approval-([1-9][0-9]*)\.(json|done)$/;
const UPGRADE_COMPLETED = "state/plans/web2-upgrade-completed.json";

export const isPrimaryApprovalFile = (name: string) =>
  name === PRIMARY_APPROVAL_CURRENT || NUMBERED.test(name);

export interface PrimaryApprovalInstallation {
  hostInstallationId: string;
  origin: string;
  hostFingerprint: string;
  communityId: string;
  installationId: string;
  enrollmentId: string;
  upgraded: boolean;
}

export interface PrimaryApprovalCheckInput {
  primary: HnsRedirectTls;
  carried: ReadonlySet<string>;
  bytes: ReadonlyMap<string | undefined, Buffer>;
  issuer: Web2HostIssuerPublic | undefined;
  currentDigest?: string;
  installation?: PrimaryApprovalInstallation;
}

interface PrimaryApprovalBody extends PrimaryIdentity, PrimaryPlacement {
  schema: "pirate.hns-primary-approval/1";
  origin: string;
  spkiSha256: string;
  issuedAt: number;
  sequence: number;
}

function decodeUtf8(body: Buffer | undefined, maxBytes: number): string | undefined {
  if (!body || body.length === 0 || body.length > maxBytes) return undefined;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(body); } catch { return undefined; }
}

function parseEnvelope(text: string): { signed: SignedRecord<PrimaryApprovalBody>; body: PrimaryApprovalBody } | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    const row = object(parsed);
    exact(row, ["schema", "keyId", "body", "signature"]);
    assert(row.schema === "pirate.local-signed-record/1" && typeof row.keyId === "string" && typeof row.signature === "string");
    const body = object(row.body);
    exact(body, ["schema", "origin", "communityId", "installationId", "enrollmentId", "hostFingerprint",
      "ipv4", "ipv6", "spkiSha256", "issuedAt", "sequence"]);
    assert(body.schema === "pirate.hns-primary-approval/1" &&
      typeof body.origin === "string" &&
      Number.isSafeInteger(body.issuedAt) && (body.issuedAt as number) > 0 &&
      Number.isSafeInteger(body.sequence) && (body.sequence as number) > 0 &&
      typeof body.spkiSha256 === "string" && rawDigest(body.spkiSha256));
    primaryIdentity({
      communityId: body.communityId as string,
      installationId: body.installationId as string,
      enrollmentId: body.enrollmentId as string,
    });
    primaryPlacement({ ipv4: body.ipv4, ipv6: body.ipv6, hostFingerprint: body.hostFingerprint });
    assert(canonicalProfile(parsed) + "\n" === text);
    return {
      signed: parsed as SignedRecord<PrimaryApprovalBody>,
      body: body as unknown as PrimaryApprovalBody,
    };
  } catch {
    return undefined;
  }
}

function samePrimaryEntrance(a: HnsRedirectTls, b: HnsRedirectTls) {
  return a.hnsHostname === b.hnsHostname &&
    a.tlsCertSha256 === b.tlsCertSha256 &&
    a.allowedSpkiSha256.length === b.allowedSpkiSha256.length &&
    a.allowedSpkiSha256.every((pin, i) => pin === b.allowedSpkiSha256[i]);
}

/** Check captured primary Handshake approval files against the copied policy,
 * installation identity, leaf key and pinned registrar keys. */
export function primaryApprovalProblems(input: PrimaryApprovalCheckInput): { object: string; reason: string }[] {
  const { primary, carried, bytes, issuer, currentDigest, installation } = input;
  const hasCurrent = carried.has(PRIMARY_APPROVAL_CURRENT);
  const invalidNames: string[] = [];
  let latest = 0;
  for (const name of carried) {
    const found = NUMBERED.exec(name);
    if (!found) continue;
    const raw = found[1]!, sequence = Number(raw);
    if (!Number.isSafeInteger(sequence) || String(sequence) !== raw) {
      invalidNames.push(name);
      continue;
    }
    if (sequence > latest) latest = sequence;
  }
  const hasAnyApprovalFile = hasCurrent || latest > 0 || invalidNames.length > 0;

  let policy: Web2RuntimeBindingPolicy | undefined;
  let placement: PrimaryPlacement | undefined;
  let policyVerified = false;
  let placementInvalid = false;
  const backendBytes = bytes.get(BACKEND);
  if (issuer && backendBytes) {
    try {
      const parsedBackend = JSON.parse(backendBytes.toString("utf8")) as { bindingPolicy?: SignedRecord<Web2RuntimeBindingPolicy> };
      assert(parsedBackend.bindingPolicy);
      const verified = verifyRecord(parsedBackend.bindingPolicy, issuer.trust);
      if (installation) assert(verified.installationId === installation.hostInstallationId);
      if (currentDigest !== undefined) assert(canonicalDigest(verified) === currentDigest);
      const copiedPrimary = policyPrimary(verified);
      const tls = verified.ingress?.tls;
      assert(copiedPrimary && samePrimaryEntrance(copiedPrimary, primary) && tls?.kind === "hns-primary");
      policy = verified;
      policyVerified = true;
      if (tls.kind === "hns-primary" && Object.hasOwn(tls, "placement") && tls.placement !== undefined) {
        try {
          const checkedPlacement = primaryPlacement(tls.placement);
          assert(checkedPlacement.hostFingerprint === verified.hostFingerprint);
          placement = checkedPlacement;
        } catch {
          placementInvalid = true;
        }
      }
    } catch {
      policy = undefined;
      policyVerified = false;
    }
  }

  // An unplaced pre-installation primary policy with no approval files has no
  // installed placement to establish yet. Every composeHost primary sets placement.
  if (policyVerified && !placement && !placementInvalid && !hasAnyApprovalFile) return [];

  if (!hasAnyApprovalFile) {
    if (placement) {
      const previouslyEstablished = Boolean(installation?.upgraded || carried.has(UPGRADE_COMPLETED));
      return [{
        object: PRIMARY_APPROVAL_CURRENT,
        reason: previouslyEstablished
          ? "the established primary Handshake approval is missing on the server, and a return stops without it"
          : "the first primary Handshake approval is still pending or missing, and a closed return needs a committed approval",
      }];
    }
    if (placementInvalid) {
      return [{
        object: PRIMARY_APPROVAL_CURRENT,
        reason: "the copied runtime policy placement is invalid, so primary Handshake approval cannot be verified",
      }];
    }
    return [];
  }

  const problems: { object: string; reason: string }[] = [];
  const seen = new Set<string>();
  const push = (object: string, reason: string) => {
    if (!seen.has(object)) {
      seen.add(object);
      problems.push({ object, reason });
    }
  };

  if (invalidNames.length) {
    for (const name of invalidNames.sort())
      push(name, "the primary Handshake approval sequence number is invalid, and a return stops with it");
    return problems;
  }
  if (!latest) {
    push(PRIMARY_APPROVAL_CURRENT,
      "the current primary Handshake approval has no matching numbered archive or completion digest, and a return stops with it");
    return problems;
  }

  const latestArchive = `state/wizard/primary-approval-${latest}.json`;
  const latestDone = `state/wizard/primary-approval-${latest}.done`;
  const hasArchive = carried.has(latestArchive);
  const hasDone = carried.has(latestDone);

  if (!hasCurrent)
    push(PRIMARY_APPROVAL_CURRENT, `the current primary Handshake approval is missing for sequence ${latest}, and a return stops without it`);
  if (!hasArchive)
    push(latestArchive, "the latest numbered primary Handshake approval archive is missing, and a return stops without it");
  if (!hasDone)
    push(latestDone, "the completion digest for the latest primary Handshake approval is missing, and a return stops without it");

  const archiveBuf = hasArchive ? bytes.get(latestArchive) : undefined;
  const archiveText = decodeUtf8(archiveBuf, PRIMARY_APPROVAL_MAX_BYTES);
  const parsedArchive = archiveText !== undefined ? parseEnvelope(archiveText) : undefined;
  if (hasArchive && (!parsedArchive || parsedArchive.body.sequence !== latest))
    push(latestArchive, "the latest numbered primary Handshake approval archive is damaged or does not match its sequence, and a return stops with it");

  const currentBuf = hasCurrent ? bytes.get(PRIMARY_APPROVAL_CURRENT) : undefined;
  const currentText = decodeUtf8(currentBuf, PRIMARY_APPROVAL_MAX_BYTES);
  if (hasCurrent) {
    if (!currentBuf || currentText === undefined) {
      push(PRIMARY_APPROVAL_CURRENT, "the current primary Handshake approval is damaged, and a return stops with it");
    } else if (hasArchive && archiveBuf !== undefined) {
      if (!currentBuf.equals(archiveBuf)) {
        const parsedCurrent = parseEnvelope(currentText);
        if (parsedCurrent && parsedCurrent.body.sequence < latest) {
          push(PRIMARY_APPROVAL_CURRENT,
            `the current primary Handshake approval is older than sequence ${latest}, and a return stops without falling back`);
        } else {
          push(PRIMARY_APPROVAL_CURRENT,
            "the current primary Handshake approval does not match the latest numbered archive, and a return stops with it");
        }
      }
    } else {
      const parsedCurrent = parseEnvelope(currentText);
      if (!parsedCurrent) {
        push(PRIMARY_APPROVAL_CURRENT, "the current primary Handshake approval is damaged, and a return stops with it");
      } else if (parsedCurrent.body.sequence < latest) {
        push(PRIMARY_APPROVAL_CURRENT,
          `the current primary Handshake approval is older than sequence ${latest}, and a return stops without falling back`);
      } else if (parsedCurrent.body.sequence !== latest) {
        push(PRIMARY_APPROVAL_CURRENT,
          "the current primary Handshake approval does not match the latest numbered sequence, and a return stops with it");
      }
    }
  }

  if (hasDone) {
    const doneBuf = bytes.get(latestDone);
    const doneText = decodeUtf8(doneBuf, PRIMARY_APPROVAL_DONE_BYTES);
    if (doneText === undefined || !rawDigest(doneText)) {
      push(latestDone, "the completion digest for the latest primary Handshake approval is damaged, and a return stops with it");
    } else if (hasArchive && archiveBuf !== undefined) {
      if (doneText !== hash(archiveBuf))
        push(latestDone, "the completion digest does not match the latest primary Handshake approval archive, and a return stops with it");
    } else if (hasCurrent && currentBuf !== undefined && doneText !== hash(currentBuf)) {
      push(latestDone, "the completion digest does not match the copied primary Handshake approval, and a return stops with it");
    }
  }

  if (problems.length || !parsedArchive) return problems;

  let keys: ReturnType<typeof requireRegistrarPins>;
  try {
    keys = requireRegistrarPins();
  } catch {
    push(PRIMARY_APPROVAL_CURRENT, "this release has no pinned primary Handshake registrar keys to verify the copied approval");
    return problems;
  }

  try {
    const key = keys.find(item => item.keyId === parsedArchive.signed.keyId);
    assert(key);
    verifyRecord(parsedArchive.signed, key);
  } catch {
    push(PRIMARY_APPROVAL_CURRENT, "the latest primary Handshake approval signature cannot be verified with the pinned registrar keys");
    return problems;
  }

  if (!policyVerified || !policy || !placement || placementInvalid) {
    push(PRIMARY_APPROVAL_CURRENT, "the copied runtime policy lacks verified primary placement to check the copied approval");
    return problems;
  }
  if (!installation) {
    push(PRIMARY_APPROVAL_CURRENT, "the copied installation record is unavailable to check the primary Handshake approval");
    return problems;
  }

  try {
    const pem = bytes.get(primary.tlsCertFile);
    assert(pem);
    const spkiSha256 = hash(new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" }));
    assert(installation.origin === policy.origin && installation.hostFingerprint === policy.hostFingerprint);
    const expected: PrimaryApprovalBody = {
      schema: "pirate.hns-primary-approval/1",
      origin: policy.origin,
      ...primaryIdentity({
        communityId: installation.communityId,
        installationId: installation.installationId,
        enrollmentId: installation.enrollmentId,
      }),
      ...placement,
      spkiSha256,
      issuedAt: parsedArchive.body.issuedAt,
      sequence: parsedArchive.body.sequence,
    };
    assert(canonicalProfile(parsedArchive.body) === canonicalProfile(expected));
  } catch {
    push(PRIMARY_APPROVAL_CURRENT, "the latest primary Handshake approval does not match the copied site identity, placement or leaf key");
  }
  return problems;
}
