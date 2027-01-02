import type { D1Database } from "@cloudflare/workers-types";
import { exact, insist, object } from "./common.ts";
import {
  nativeCanonical,
  nativeDigest,
  verifyNativeRecord,
} from "./native-business-binding.ts";
import { linuxWeb2DraftFrom } from "../community-setup/linux-web2-profile.ts";
import type { Web2InstallPlan } from "../../deploy/linux/web2-profile-authority.ts";
import type { FullRelease } from "../../deploy/linux/installed-release.ts";
import type {
  SignedRecord,
  TrustAnchor,
} from "../../deploy/linux/installed-records.ts";

export interface Web2NativeOriginal {
  schema: "pirate.web2-native-application-original/1";
  record: SignedRecord<Web2InstallPlan>;
  // The application validates signed identity, not the host filesystem. The
  // installed launcher separately requires and verifies the complete release.
  release: SignedRecord<
    Pick<FullRelease, "schema" | "artifactDigest" | "sourceDigest"> & {
      publishingAttachmentDigest?: `0x${string}`;
      serviceCredentialSha256?: `0x${string}`;
      graph: Pick<
        FullRelease["graph"],
        "installationId" | "durableScope" | "directoryRuntimeBinding"
      >;
    }
  >;
  trust: TrustAnchor;
  durableScope: string;
}

/** A separately signed app identity. The host still verifies the FULL artifact
 * inventory; never redact a signed body or send that inventory into app D1. */
export function web2ApplicationReleaseBody(
  release: Pick<
    FullRelease,
    "schema" | "artifactDigest" | "sourceDigest" | "graph"
  >,
): Web2NativeOriginal["release"]["body"] {
  const attachment = release.graph.applicationBindings.filter(x => x.name === "WEB2_PUBLISHING_ATTACHMENT_SHA256");
  insist(attachment.length <= 1 && (!attachment.length || (typeof attachment[0]!.text === "string" && /^0x[0-9a-f]{64}$/.test(attachment[0]!.text))),"web2_publishing_attachment_changed",503);
  const credential = release.graph.applicationBindings.filter(x => x.name === "SERVICE_CREDENTIAL_SHA256");
  insist(credential.length <= 1 && (!credential.length || (typeof credential[0]!.text === "string" && /^0x[0-9a-f]{64}$/.test(credential[0]!.text))),"web2_service_credential_changed",503);
  return {
    ...(attachment.length ? {publishingAttachmentDigest:attachment[0]!.text as `0x${string}`} : {}),
    ...(credential.length ? {serviceCredentialSha256:credential[0]!.text as `0x${string}`} : {}),
    schema: release.schema,
    artifactDigest: release.artifactDigest,
    sourceDigest: release.sourceDigest,
    graph: {
      installationId: release.graph.installationId,
      durableScope: release.graph.durableScope,
      directoryRuntimeBinding: release.graph.directoryRuntimeBinding,
    },
  };
}

/** Only the installed server binding is trusted to supply this public key.
 * A document sent in a request can never select this trust anchor. */
export async function web2NativeOriginal(
  raw: string,
): Promise<Web2NativeOriginal> {
  insist(raw.length <= 1024 ** 2, "web2_native_original_size", 503);
  const input: Web2NativeOriginal = JSON.parse(raw);
  exact(object(input), [
    "schema",
    "record",
    "release",
    "trust",
    "durableScope",
  ]);
  exact(object(input.trust), ["keyId", "spki"]);
  insist(
    input.schema === "pirate.web2-native-application-original/1" &&
      /^[a-f0-9]{64}(?![\s\S])/.test(input.durableScope),
    "explicit_web2_native_original_required",
    503,
  );
  await verifyNativeRecord(input.record, input.trust);
  await verifyNativeRecord(input.release, input.trust);
  const body = input.record.body,
    release = input.release.body;
  exact(object(release), [
    "schema",
    "artifactDigest",
    "sourceDigest",
    "graph",
    ...(Object.hasOwn(release,"publishingAttachmentDigest") ? ["publishingAttachmentDigest"] : []),
    ...(Object.hasOwn(release,"serviceCredentialSha256") ? ["serviceCredentialSha256"] : []),
  ]);
  exact(object(release.graph), [
    "installationId",
    "durableScope",
    "directoryRuntimeBinding",
  ]);
  exact(object(body), [
    "schema",
    "planId",
    "installationId",
    "durableScope",
    "generation",
    "draft",
    "releaseArtifactDigest",
    "releaseSourceDigest",
    "targetDigest",
    "hostFingerprint",
    "enrollment",
    "registrationAuthority",
    ...(Object.hasOwn(body,"publishingAttachmentDigest") ? ["publishingAttachmentDigest"] : []),
  ]);
  const draft = linuxWeb2DraftFrom(body.draft);
  insist(
    body.schema === "pirate.linux-web2-install-plan/1" &&
      nativeCanonical(draft) === nativeCanonical(body.draft) &&
      body.planId === "web2-" + draft.enrollment.enrollmentId.slice(2) &&
      Number.isSafeInteger(body.generation) &&
      body.generation > 0 &&
      release.schema === "pirate.complete-linux-web2-release/1" &&
      release.graph.installationId === body.installationId &&
      release.graph.durableScope === input.durableScope &&
      body.durableScope === input.durableScope &&
      body.releaseArtifactDigest === release.artifactDigest &&
      body.releaseSourceDigest === release.sourceDigest &&
      body.publishingAttachmentDigest === release.publishingAttachmentDigest &&
      (!Object.hasOwn(body,"publishingAttachmentDigest") || (typeof body.publishingAttachmentDigest === "string" && /^0x[0-9a-f]{64}$/.test(body.publishingAttachmentDigest))) &&
      (!Object.hasOwn(release,"serviceCredentialSha256") || (typeof release.serviceCredentialSha256 === "string" && /^0x[0-9a-f]{64}$/.test(release.serviceCredentialSha256))) &&
      nativeCanonical(JSON.parse(release.graph.directoryRuntimeBinding)) ===
        nativeCanonical(draft.deployment) &&
      ((body.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1" &&
        body.enrollment.transactionHash ===
          draft.enrollment.operations.find((op) => op.kind === "registration")
            ?.transactionHash) ||
        (body.enrollment.schema ===
            "pirate.linux-web2-installation-authorization/1" &&
          body.enrollment.enrollmentId === draft.enrollment.enrollmentId &&
          body.enrollment.controller === draft.configuration.controller &&
          draft.authorization !== undefined)),
    "web2_native_original_binding_changed",
    503,
  );
  return input;
}

export interface Web2NativeUpgrade {
  schema: "pirate.web2-native-application-upgrade/1";
  originalDigest: string;
  previousGeneration: number;
  previousPlanDigest: string;
  previousReleaseSha256: string;
  previousUpgradeDigest?: string;
  releaseSha256: string;
  record: SignedRecord<Web2InstallPlan>;
  release: Web2NativeOriginal["release"];
  trust: TrustAnchor;
  durableScope: string;
}

/** Verify a signed same-installation Web2 upgrade chained to the immutable GEN-1
 * original. Foreign trust, mismatched installation/scope/origin/community, or
 * non-increasing generations fail closed. */
export async function web2NativeUpgrade(
  raw: string,
  originalRaw: string,
): Promise<{
  original: Web2NativeOriginal;
  upgrade: Web2NativeUpgrade;
  originalDigest: string;
  upgradeDigest: string;
}> {
  const original = await web2NativeOriginal(originalRaw);
  const originalDigest = nativeDigest(original);
  insist(raw.length <= 1024 ** 2, "web2_native_upgrade_size", 503);
  const input: Web2NativeUpgrade = JSON.parse(raw);
  const row = object(input);
  exact(row, [
    "schema",
    "originalDigest",
    "previousGeneration",
    "previousPlanDigest",
    "previousReleaseSha256",
    ...(Object.hasOwn(row, "previousUpgradeDigest")
      ? ["previousUpgradeDigest"]
      : []),
    "releaseSha256",
    "record",
    "release",
    "trust",
    "durableScope",
  ]);
  exact(object(input.trust), ["keyId", "spki"]);
  insist(
    input.trust.keyId === original.trust.keyId &&
      input.trust.spki === original.trust.spki,
    "web2_native_upgrade_foreign_trust",
    503,
  );
  insist(
    input.schema === "pirate.web2-native-application-upgrade/1" &&
      input.originalDigest === originalDigest &&
      input.durableScope === original.durableScope &&
      /^[a-f0-9]{64}(?![\s\S])/.test(input.previousPlanDigest) &&
      /^[a-f0-9]{64}(?![\s\S])/.test(input.previousReleaseSha256) &&
      /^[a-f0-9]{64}(?![\s\S])/.test(input.releaseSha256),
    "explicit_web2_native_upgrade_required",
    503,
  );
  await verifyNativeRecord(input.record, original.trust);
  await verifyNativeRecord(input.release, original.trust);
  const body = input.record.body,
    release = input.release.body,
    origBody = original.record.body;
  exact(object(release), [
    "schema",
    "artifactDigest",
    "sourceDigest",
    "graph",
    ...(Object.hasOwn(release, "publishingAttachmentDigest")
      ? ["publishingAttachmentDigest"]
      : []),
    ...(Object.hasOwn(release, "serviceCredentialSha256")
      ? ["serviceCredentialSha256"]
      : []),
  ]);
  exact(object(release.graph), [
    "installationId",
    "durableScope",
    "directoryRuntimeBinding",
  ]);
  exact(object(body), [
    "schema",
    "planId",
    "installationId",
    "durableScope",
    "generation",
    "draft",
    "releaseArtifactDigest",
    "releaseSourceDigest",
    "targetDigest",
    "hostFingerprint",
    "enrollment",
    "registrationAuthority",
    ...(Object.hasOwn(body, "publishingAttachmentDigest")
      ? ["publishingAttachmentDigest"]
      : []),
  ]);
  const draft = linuxWeb2DraftFrom(body.draft),
    origDraft = origBody.draft;
  const fromOriginal = input.previousGeneration === origBody.generation;
  insist(
    Number.isSafeInteger(input.previousGeneration) &&
      input.previousGeneration >= origBody.generation &&
      Number.isSafeInteger(body.generation) &&
      body.generation > input.previousGeneration &&
      (fromOriginal
        ? input.previousPlanDigest === nativeDigest(origBody) &&
          input.previousUpgradeDigest === undefined
        : typeof input.previousUpgradeDigest === "string" &&
          /^[a-f0-9]{64}(?![\s\S])/.test(input.previousUpgradeDigest)),
    "web2_native_upgrade_lineage_invalid",
    503,
  );
  const regOp = draft.enrollment.operations.find(
    (op) => op.kind === "registration",
  );
  insist(
    body.schema === "pirate.linux-web2-install-plan/1" &&
      nativeCanonical(draft) === nativeCanonical(body.draft) &&
      body.planId === origBody.planId &&
      body.installationId === origBody.installationId &&
      body.durableScope === original.durableScope &&
      body.hostFingerprint === origBody.hostFingerprint &&
      release.schema === "pirate.complete-linux-web2-release/1" &&
      release.graph.installationId === origBody.installationId &&
      release.graph.durableScope === original.durableScope &&
      body.releaseArtifactDigest === release.artifactDigest &&
      body.releaseSourceDigest === release.sourceDigest &&
      body.publishingAttachmentDigest === release.publishingAttachmentDigest &&
      body.publishingAttachmentDigest === origBody.publishingAttachmentDigest &&
      release.serviceCredentialSha256 === original.release.body.serviceCredentialSha256 &&
      (!Object.hasOwn(release, "serviceCredentialSha256") ||
        (typeof release.serviceCredentialSha256 === "string" &&
          /^0x[0-9a-f]{64}$/.test(release.serviceCredentialSha256))) &&
      draft.origin === origDraft.origin &&
      draft.name === origDraft.name &&
      draft.enrollment.enrollmentId === origDraft.enrollment.enrollmentId &&
      draft.enrollment.communityId === origDraft.enrollment.communityId &&
      draft.enrollment.installationId === origDraft.enrollment.installationId &&
      draft.enrollment.configurationUri ===
        origDraft.enrollment.configurationUri &&
      nativeCanonical(draft.deployment) ===
        nativeCanonical(origDraft.deployment) &&
      nativeCanonical(draft.configuration) ===
        nativeCanonical(origDraft.configuration) &&
      nativeCanonical(JSON.parse(release.graph.directoryRuntimeBinding)) ===
        nativeCanonical(draft.deployment) &&
      body.enrollment.schema === "pirate.linux-web2-enrollment-evidence/1" &&
      (regOp !== undefined
        ? regOp.state === "consumed" &&
          regOp.transactionHash === body.enrollment.transactionHash
        : origBody.enrollment.schema ===
          "pirate.linux-web2-installation-authorization/1") &&
      (origBody.enrollment.schema !==
        "pirate.linux-web2-enrollment-evidence/1" ||
        (body.enrollment.transactionHash ===
          origBody.enrollment.transactionHash &&
          body.enrollment.registrationBlock ===
            origBody.enrollment.registrationBlock &&
          body.enrollment.registrationBlockHash ===
            origBody.enrollment.registrationBlockHash &&
          (body.enrollment.configurationRevision ===
          origBody.enrollment.configurationRevision
            ? body.enrollment.configurationSha256 ===
              origBody.enrollment.configurationSha256
            : Number.isSafeInteger(body.enrollment.configurationRevision) &&
              body.enrollment.configurationRevision >
                origBody.enrollment.configurationRevision &&
              /^[a-f0-9]{64}(?![\s\S])/.test(
                body.enrollment.configurationSha256,
              ) &&
              body.enrollment.configurationSha256 !==
                origBody.enrollment.configurationSha256))),
    "web2_native_upgrade_binding_changed",
    503,
  );
  return {
    original,
    upgrade: input,
    originalDigest,
    upgradeDigest: nativeDigest(input),
  };
}

/** Same database identity/immutable-original guards as the old initializer.
 * This new schema has no namespace or synthetic historical mapping. */
export async function initializeWeb2NativeOriginal(
  db: D1Database,
  raw: string,
) {
  const original = await web2NativeOriginal(raw),
    draft = original.record.body.draft;
  const digest = nativeDigest(original),
    bytes = nativeCanonical(original);
  await db.batch([
    db
      .prepare(
        `INSERT INTO native_application_original(singleton,original_digest,original_json)
      VALUES(1,?,?) ON CONFLICT(singleton) DO NOTHING`,
      )
      .bind(digest, bytes),
    db
      .prepare(
        `INSERT INTO native_binding_guards(id,valid) SELECT ?,CASE WHEN EXISTS(
      SELECT 1 FROM native_application_original WHERE singleton=1 AND original_digest=? AND original_json=?
    ) THEN 1 ELSE 0 END`,
      )
      .bind(crypto.randomUUID(), digest, bytes),
    db
      .prepare(
        `INSERT INTO application_identity(id,community_id,community_origin) VALUES(1,?,?) ON CONFLICT DO NOTHING`,
      )
      .bind(draft.enrollment.communityId, draft.origin),
    db
      .prepare(
        `INSERT INTO native_binding_guards(id,valid) SELECT ?,CASE WHEN EXISTS(
      SELECT 1 FROM application_identity WHERE id=1 AND community_id=? AND community_origin=?
    ) THEN 1 ELSE 0 END`,
      )
      .bind(crypto.randomUUID(), draft.enrollment.communityId, draft.origin),
  ]);
  return digest;
}
