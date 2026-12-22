import { object } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  canonicalRequestBody,
  type CanonicalAction,
} from "../packages/recognition/canonical-protocol.ts";

/** What one queue delivery read when it opened, while it holds a job's lease. */
export interface RunningDelivery {
  readonly jobId: string;
  readonly lease: string;
  readonly configuration: CommunityConfig;
}
// This process only. A restart, another process or a finished delivery finds
// nothing here, and its callbacks read the Directory themselves.
const running = new Map<string, RunningDelivery>();
const keyOf = (communityId: string, jobId: string) => `${communityId}:${jobId}`;

/** Returns the call that forgets this delivery. */
export function enterDelivery(delivery: RunningDelivery): () => void {
  const key = keyOf(delivery.configuration.communityId, delivery.jobId);
  running.set(key, delivery);
  return () => {
    // A later delivery may have taken the job over after this lease ran out.
    if (running.get(key) === delivery) running.delete(key);
  };
}

// These answer a question and change nothing. `ready` sends a signed request
// and `authorize` reserves the owner's allowance, so each opens on a new read.
const readOnlyActions: ReadonlySet<CanonicalAction> = new Set<CanonicalAction>([
  "read",
  "source",
  "posting",
  "publication",
  "find_publication",
  "audio",
]);

/** The job or post a callback asks about. It is still unauthenticated, and
 * selects only which running delivery's configuration must authenticate it. */
function subject(wire: Record<string, unknown>): { jobId?: string; postId?: string } | null {
  const action = object(wire.payload).action as CanonicalAction;
  if (!readOnlyActions.has(action)) return null;
  const body = object(wire.body);
  const named =
    action === "read" || action === "find_publication"
      ? body
      : object(action === "posting" || action === "publication" ? body.intent : body.source);
  if (typeof named.jobId === "string") return { jobId: named.jobId };
  return typeof named.postId === "string" ? { postId: named.postId } : null;
}

/** The configuration a running delivery opened with, when this read-only
 * callback is about that delivery's job and its lease is still live. */
export async function runningDeliveryConfiguration(
  request: Request,
  db: D1Database,
  communityId: string,
): Promise<CommunityConfig | undefined> {
  if (running.size === 0) return undefined;
  let asked: ReturnType<typeof subject>;
  try {
    asked = subject(await canonicalRequestBody(request.clone()));
  } catch {
    // The route reads the request again and reports what is wrong with it.
    return undefined;
  }
  if (!asked) return undefined;
  const row = await db
    .withSession("first-primary")
    .prepare(
      `SELECT j.job_id,j.lease_token FROM publication_jobs j
       JOIN media_submissions s ON s.submission_id=j.submission_id
       WHERE (j.job_id=? OR s.post_id=?) AND j.lease_token IS NOT NULL AND j.lease_until>?`,
    )
    .bind(asked.jobId ?? null, asked.postId ?? null, Date.now())
    .first<{ job_id: string; lease_token: string }>();
  const delivery = row && running.get(keyOf(communityId, row.job_id));
  return delivery && delivery.lease === row.lease_token ? delivery.configuration : undefined;
}
