/** Shared Publishing Cloudflare Worker entrypoint for a stage.
 * Serves /v1/managed-publishing/*, /health, and /v1/owner-releases/* per
 * community from D1 without any static community list or OpenAI key. */
import type { TrustAnchor } from "../record-signing.ts";
import { CommunityError, exact, insist, object, text } from "../../packages/community/common.ts";
import type { ManagedPublishingConfiguration } from "../../packages/release/managed-publishing-admission.ts";
import type { ManagedEnv } from "../../services/managed-moderation.ts";
import { selectedNetwork } from "../network.ts";
import { createPublishing } from "./publishing.ts";

export interface SharedPublishingWorkerEnv
  extends Omit<
    ManagedEnv,
    "PAIRINGS_JSON" | "DIRECTORY_PROFILES_JSON" | "MANAGED_PUBLISHING_CONFIGURATION_JSON" | "MANAGED_PUBLISHING_PROFILE"
  > {
  NETWORK: string;
  COMMUNITIES: D1Database;
  REGISTRAR_DB: D1Database;
  SERVICE_CONFIGURATION_TRUST_JSON: string;
  PRIMARY_TRUST_JSON: string;
  PUBLISHING_JOURNAL_JSON: string;
}

function parseJournal(input: unknown): ManagedPublishingConfiguration["journal"] {
  const row = object(JSON.parse(text(input, 1024)));
  exact(row, ["epoch", "restoreAnchorSha256"]);
  return {
    epoch: text(row.epoch, 66) as `0x${string}`,
    restoreAnchorSha256: text(row.restoreAnchorSha256, 66) as `0x${string}`,
  };
}

function buildPublishing(env: SharedPublishingWorkerEnv) {
  const network = selectedNetwork(env.NETWORK);
  const trust: TrustAnchor = JSON.parse(text(env.SERVICE_CONFIGURATION_TRUST_JSON, 8192));
  const primaryTrust: TrustAnchor = JSON.parse(text(env.PRIMARY_TRUST_JSON, 8192));
  const journal = parseJournal(env.PUBLISHING_JOURNAL_JSON);
  return createPublishing({
    network: network.stage,
    communities: env.COMMUNITIES,
    registrar: env.REGISTRAR_DB,
    primaryTrust,
    trust,
    origin: env.SERVICE_ORIGIN,
    journal,
    runtime: env,
  });
}

export default {
  async fetch(request: Request, env: SharedPublishingWorkerEnv): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/v1/internal/availability") {
        selectedNetwork(env.NETWORK);
        const journal = parseJournal(env.PUBLISHING_JOURNAL_JSON);
        buildPublishing(env);
        insist(
          typeof env.MODERATION_SIGNER_PRIVATE_KEY === "string" &&
            /^0x[0-9a-fA-F]{64}$/.test(env.MODERATION_SIGNER_PRIVATE_KEY) &&
            typeof env.FILEBASE_IPFS_TOKEN === "string" &&
            env.FILEBASE_IPFS_TOKEN.length > 0 &&
            Boolean(env.MEDIA) &&
            Boolean(env.JOBS),
          "managed_service_unavailable",
          503,
        );
        const row = await env.DB.prepare(
          "SELECT origin, epoch, restore_anchor_sha256 FROM managed_publishing_installation WHERE origin=?",
        ).bind(env.SERVICE_ORIGIN).first<{ origin: string; epoch: string; restore_anchor_sha256: string }>();
        insist(
          row !== null &&
            row.origin === env.SERVICE_ORIGIN &&
            row.epoch === journal.epoch &&
            row.restore_anchor_sha256 === journal.restoreAnchorSha256,
          "managed_service_unavailable",
          503,
        );
        return Response.json(
          { ok: true, origin: row.origin, epoch: row.epoch, restoreAnchorSha256: row.restore_anchor_sha256 },
          { status: 200, headers: { "cache-control": "no-store" } },
        );
      }
      const publishing = buildPublishing(env);
      return await publishing.fetch(request);
    } catch (error) {
      return Response.json(
        { error: error instanceof CommunityError ? error.code : "managed_service_unavailable" },
        { status: error instanceof CommunityError ? error.status : 503, headers: { "cache-control": "no-store" } },
      );
    }
  },
  async queue(batch: MessageBatch<{ admissionId: string }>, env: SharedPublishingWorkerEnv) {
    await buildPublishing(env).queue(batch);
  },
  async scheduled(event: ScheduledController, env: SharedPublishingWorkerEnv) {
    await buildPublishing(env).scheduled(event);
  },
} satisfies ExportedHandler<SharedPublishingWorkerEnv, { admissionId: string }>;
