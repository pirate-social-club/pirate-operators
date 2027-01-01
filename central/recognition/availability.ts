/** Pure availability check helper for the shared Recognition Worker.
 * Shared by central/recognition/worker.ts (in workerd) and offline Node tests
 * without importing cloudflare:workers DurableObject into Node. */
import { privateKeyToAccount } from "viem/accounts";
import { insist, text } from "../../packages/community/common.ts";
import {
  trustedRecognitionServicePolicy,
  type SharedRecognitionServicePolicy,
} from "../../services/shared-recognition-configuration.ts";
import type { WorkerEnv } from "../../services/shared-recognition-worker.ts";
import { selectedNetwork } from "../network.ts";
import type { SignedRecord, TrustAnchor } from "../record-signing.ts";

export interface SharedRecognitionAvailabilityEnv extends WorkerEnv {
  NETWORK: string;
}

export async function recognitionAvailabilityResponse(env: SharedRecognitionAvailabilityEnv): Promise<Response> {
  try {
    selectedNetwork(env.NETWORK);
    const trust: TrustAnchor = JSON.parse(text(env.SERVICE_CONFIGURATION_TRUST_JSON, 8192));
    const record: SignedRecord<SharedRecognitionServicePolicy> = JSON.parse(
      text(env.RECOGNITION_SERVICE_POLICY_JSON, 64 * 1024),
    );
    const policy = trustedRecognitionServicePolicy(record, trust);
    insist(
      typeof env.RECOGNITION_SIGNER_PRIVATE_KEY === "string" &&
        /^0x[0-9a-fA-F]{64}$/.test(env.RECOGNITION_SIGNER_PRIVATE_KEY) &&
        privateKeyToAccount(env.RECOGNITION_SIGNER_PRIVATE_KEY as `0x${string}`).address.toLowerCase() ===
          policy.profile.signer &&
        typeof env.ACRCLOUD_HOST === "string" &&
        env.ACRCLOUD_HOST === policy.binding.identifyHost &&
        typeof env.ACRCLOUD_ACCESS_KEY === "string" &&
        env.ACRCLOUD_ACCESS_KEY.length > 0 &&
        typeof env.ACRCLOUD_ACCESS_SECRET === "string" &&
        env.ACRCLOUD_ACCESS_SECRET.length > 0 &&
        typeof env.ACRCLOUD_CATALOG_TOKEN === "string" &&
        env.ACRCLOUD_CATALOG_TOKEN.length > 0 &&
        Boolean(env.JOBS),
      "recognition_service_unavailable",
      503,
    );
    const [recRow, admRow] = await Promise.all([
      env.DB.prepare(
        "SELECT namespace, profile_sha256, journal_epoch, restore_anchor_sha256 FROM shared_recognition_installation WHERE namespace=?",
      )
        .bind(policy.profile.namespace)
        .first<{
          namespace: string;
          profile_sha256: string;
          journal_epoch: string;
          restore_anchor_sha256: string;
        }>(),
      env.ADMISSION_DB.prepare("SELECT 1 AS ok FROM sqlite_master LIMIT 1").first<{ ok: number }>(),
    ]);
    insist(
      recRow !== null &&
        recRow.namespace === policy.profile.namespace &&
        recRow.profile_sha256 === policy.profile.sha256 &&
        recRow.journal_epoch === policy.journal.epoch &&
        recRow.restore_anchor_sha256 === policy.journal.restoreAnchorSha256 &&
        admRow?.ok === 1,
      "recognition_service_unavailable",
      503,
    );
    return Response.json(
      { ok: true, namespace: policy.profile.namespace, profileSha256: policy.profile.sha256 },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  } catch {
    return Response.json(
      { error: "recognition_service_unavailable" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
