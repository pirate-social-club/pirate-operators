import {
  accountSession,
  authenticatedWrite,
  type AuthContext,
} from "../packages/community/accounts.ts";
import { exact, insist, integer, jsonBody, object, publicId, text } from "../packages/community/common.ts";
import {
  LIVE_VERSION,
  type LiveSetupView,
} from "../packages/community/live.ts";

interface LiveEnv {
  DB: D1Database;
  MEDIA: R2Bucket;
  LIVE_FUNDING_ADDRESS?: string;
}

interface StoredLiveSetup extends Omit<LiveSetupView, "phase" | "confirmations" | "updatedAtMs"> {
  readonly updatedAtMs: number;
}

const REQUIRED_CONFIRMATIONS = 3;
const REPLAY_HOURS = 72;
const AMOUNT_DISPLAY = "1.11 xBZZ";
const DEFAULT_FUNDING_ADDRESS = "0x0000000000000000000000000000000000000001";
const CONFIRMING_AFTER_MS = 2_000;
const PREPARING_AFTER_MS = 5_000;
const READY_AFTER_MS = 8_000;

function key(communityId: string, id: string) {
  return `live/${communityId}/setup/${id}.json`;
}
function requestKey(communityId: string, accountId: string, requestId: string) {
  return `live/${communityId}/setup-request/${accountId}/${requestId}.json`;
}
async function readJson<T>(bucket: R2Bucket, objectKey: string): Promise<T | null> {
  const stored = await bucket.get(objectKey);
  if (!stored) return null;
  return JSON.parse(await stored.text()) as T;
}
async function writeJson(bucket: R2Bucket, objectKey: string, value: unknown) {
  await bucket.put(objectKey, JSON.stringify(value), {
    httpMetadata: { contentType: "application/json" },
  });
}
function phaseAt(createdAtMs: number, nowMs: number) {
  const elapsed = Math.max(0, nowMs - createdAtMs);
  if (elapsed >= READY_AFTER_MS)
    return { phase: "ready" as const, confirmations: REQUIRED_CONFIRMATIONS };
  if (elapsed >= PREPARING_AFTER_MS)
    return { phase: "preparing" as const, confirmations: REQUIRED_CONFIRMATIONS };
  if (elapsed >= CONFIRMING_AFTER_MS) {
    const count = Math.min(
      REQUIRED_CONFIRMATIONS,
      1 + Math.floor((elapsed - CONFIRMING_AFTER_MS) / 1_000),
    );
    return { phase: "confirming" as const, confirmations: count };
  }
  return { phase: "waiting" as const, confirmations: 0 };
}
function view(stored: StoredLiveSetup, nowMs: number): LiveSetupView {
  const progress = phaseAt(stored.createdAtMs, nowMs);
  return {
    ...stored,
    phase: progress.phase,
    confirmations: progress.confirmations,
    updatedAtMs: nowMs,
  };
}
function validSetup(value: StoredLiveSetup | null): StoredLiveSetup | null {
  if (
    !value ||
    value.schema !== LIVE_VERSION ||
    typeof value.id !== "string" ||
    typeof value.communityId !== "string" ||
    typeof value.accountId !== "string" ||
    typeof value.title !== "string" ||
    typeof value.createdAtMs !== "number" ||
    typeof value.paymentAddress !== "string"
  )
    return null;
  return value;
}

/** Local live funding setup. The fixture progression simulates detection,
 * confirmation and storage preparation; it never checks or moves real funds. */
export async function communityLiveApi(
  request: Request,
  env: LiveEnv,
  context: AuthContext,
  reply: (body: unknown, status?: number) => Response,
) {
  const url = new URL(request.url);
  const item = /^\/api\/live\/setup\/([a-f0-9-]{36})(\/go-live)?$/.exec(url.pathname);
  if (url.pathname !== "/api/live/setup" && !item) return null;
  insist(!url.search, "invalid_request", 400);
  const nowMs = Date.now();
  if (url.pathname === "/api/live/setup") {
    insist(request.method === "POST", "method_not_allowed", 405);
    const session = await authenticatedWrite(request, env.DB, context);
    const body = object(await jsonBody(request));
    exact(body, ["requestId", "title"]);
    const requestId = text(body.requestId, 128);
    insist(/^[a-zA-Z0-9_-]{16,128}$/.test(requestId), "invalid_request", 400);
    const title = text(body.title, 300).trim();
    insist(title, "invalid_request", 400);
    const idemKey = requestKey(context.communityId, session.account_id, requestId);
    const existingPointer = await readJson<{ id?: unknown }>(env.MEDIA, idemKey);
    if (existingPointer && typeof existingPointer.id === "string") {
      const existing = validSetup(await readJson<StoredLiveSetup>(env.MEDIA, key(context.communityId, existingPointer.id)));
      insist(existing, "live_setup_not_found", 404);
      return reply({ setup: view(existing, nowMs) });
    }
    const id = crypto.randomUUID();
    const stored: StoredLiveSetup = {
      schema: LIVE_VERSION,
      id,
      communityId: context.communityId,
      accountId: session.account_id,
      title,
      requiredConfirmations: REQUIRED_CONFIRMATIONS,
      amountDisplay: AMOUNT_DISPLAY,
      network: "Gnosis",
      paymentAddress: env.LIVE_FUNDING_ADDRESS ?? DEFAULT_FUNDING_ADDRESS,
      fundedUntilMs: nowMs + REPLAY_HOURS * 60 * 60 * 1000,
      replayHours: REPLAY_HOURS,
      fundingMode: "local-fixture",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    await writeJson(env.MEDIA, key(context.communityId, id), stored);
    await writeJson(env.MEDIA, idemKey, { id });
    return reply({ setup: view(stored, nowMs) }, 201);
  }
  const id = item![1]!;
  const read = request.method === "GET";
  const session = read
    ? await accountSession(request, env.DB, context)
    : await authenticatedWrite(request, env.DB, context);
  const stored = validSetup(await readJson<StoredLiveSetup>(env.MEDIA, key(context.communityId, id)));
  insist(
    stored && stored.accountId === session.account_id && stored.communityId === context.communityId,
    "live_setup_not_found",
    404,
  );
  if (!item![2]) {
    insist(read, "method_not_allowed", 405);
    return reply({ setup: view(stored, nowMs) });
  }
  insist(request.method === "POST", "method_not_allowed", 405);
  const current = view(stored, nowMs);
  insist(current.phase === "ready", "live_setup_not_ready", 409);
  // Broadcast publication is intentionally a separate boundary. This checkpoint
  // proves the explicit action is reached without creating a public effect here.
  return reply({ setup: current });
}
