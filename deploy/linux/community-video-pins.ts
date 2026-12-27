import { verifyMessage, type Hex } from "viem";
import {
  bytes32,
  canonical,
  hashJson,
  insist,
  object,
} from "../../packages/community/common.ts";
import {
  configureBudget,
  reserveBudget,
  settleBudget,
} from "../../packages/community/budgets.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import {
  preparePin,
  readBounded,
  type IpfsTransport,
} from "../../packages/community/ipfs.ts";
import { pinEntries } from "../../packages/community/pin-list.ts";
import { holdsPin, pinMissing } from "../../packages/community/pin-missing.ts";
import { ipfsUri } from "../../packages/community/manifest-core.ts";
import {
  VIDEO_HELD_PATH,
  VIDEO_PIN_LIMIT,
  VIDEO_PIN_PATH,
  videoPinScope,
  type VideoPinSite,
  type VideoRole,
} from "../../packages/community-media/video-pin.ts";
import {
  ownerBudgetKey,
  reserveOwnerBudget,
  ownerWindowCondition,
  requireOwnerGrantTime,
  type OwnerBudgetGrant,
} from "../../packages/release/owner-grant.ts";
import { competingVideoPurchase, reconcileVideoPurchase } from "./reconcile-video-purchase.ts";
import { pinRefusalStatus } from "./pin-refusal.ts";
import type {
  CommunityPinExecutorInputs,
  VideoPinDispatch,
} from "./community-publication-pins.ts";

/** An add or a removal whose answer was lost can still arrive. After this it
 * cannot. */
export const LATE_ADD_MS = 60 * 60_000;

/** Pause before a definitely refused upload returns to prepared. */
export const REFUSAL_PAUSE_MS = 10 * 60_000;

/** Wait before an in-doubt upload may return to prepared on a missing-pin answer. */
export const DOUBT_WAIT_MS = LATE_ADD_MS + REFUSAL_PAUSE_MS;

/** The site does not wait longer for the answer. */
const HELD_MS = 5_000;

// Empty URI reserves an operation before its job has a file. "!" marks
// placement, even for an empty inventory. "*" protects every address.
export const returnedFilesSchema = `CREATE TABLE IF NOT EXISTS pin_returned_files(
  operation_id TEXT NOT NULL, uri TEXT NOT NULL, source TEXT NOT NULL, role TEXT NOT NULL,
  intent TEXT, lost INTEGER NOT NULL DEFAULT 0, withdrawn INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(operation_id,uri)
);
CREATE INDEX IF NOT EXISTS returned_uri ON pin_returned_files(uri);
CREATE TABLE IF NOT EXISTS pin_returned_readbacks(
  operation_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, generation INTEGER NOT NULL,
  bucket TEXT NOT NULL, sent_at INTEGER NOT NULL, provider_receipt_json TEXT
);
CREATE TABLE IF NOT EXISTS pin_removals_impossible(operation_id TEXT PRIMARY KEY);
CREATE VIEW IF NOT EXISTS kept_storage AS
  SELECT uri,source,role,withdrawn,operation_id FROM pin_returned_files
  JOIN pin_removals_impossible USING(operation_id) WHERE uri<>''
  ORDER BY withdrawn DESC,uri,source;
CREATE VIEW IF NOT EXISTS kept_storage_count AS SELECT CASE
  WHEN EXISTS(SELECT 1 FROM pin_returned_files WHERE operation_id='*') THEN 'unknown'
  ELSE count(DISTINCT uri) END AS files FROM kept_storage;
CREATE TABLE IF NOT EXISTS video_pin_removals(
  operation_id TEXT PRIMARY KEY, completed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS video_pin_removed(
  operation_id TEXT PRIMARY KEY, intent TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS video_pin_removal_attempts(
  operation_id TEXT PRIMARY KEY
);`;

export const videoPinSchema = `${returnedFilesSchema}
CREATE TABLE IF NOT EXISTS pin_removals_unanswered(
  operation_id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS video_pin_removals_unconfirmed(
  operation_id TEXT PRIMARY KEY, since INTEGER NOT NULL
);`;

const hasDoubt = async (db: D1Database, key: string) =>
  !!await db.prepare("SELECT 1 FROM pin_returned_doubt WHERE operation_id=?").bind(key).first();

/** The highest token number whose bucket the owner has given up, or 0. The vault
 * is in no copy, so this journal keeps it for a later return. `here`: it was given
 * up on this server, so the site has been in no later bucket than the present one. */
export async function bucketsGone(db: D1Database, input: Pick<CommunityPinExecutorInputs, "vault" | "now">) {
  const here = await input.vault.goneThrough(), kept = () => db
    .prepare("SELECT through,noted_at FROM pin_buckets_gone ORDER BY through DESC LIMIT 1").first<{ through: number; noted_at: number }>();
  let noted = await kept();
  if (here > (noted?.through ?? 0)) {
    // Before the first file, so before every post, of the new bucket.
    await db.prepare("INSERT INTO pin_buckets_gone(through,noted_at) VALUES(?,?) ON CONFLICT DO NOTHING")
      .bind(here, (input.now ?? Date.now)()).run();
    noted = await kept();
  }
  return { through: noted?.through ?? 0, notedAt: noted?.noted_at ?? 0, here: here > 0 && here === noted?.through };
}

/** Ends the removal of a file whose bucket is gone. Nobody can remove it there. */
export const removalImpossible = (db: D1Database, id: string) =>
  db.prepare("INSERT INTO pin_removals_impossible VALUES(?) ON CONFLICT DO NOTHING").bind(id).run();

/** Returns an operation whose saved receipt proves a definite 4xx refusal
 * (non-empty body, other than 408) back to prepared once REFUSAL_PAUSE_MS has
 * passed since the exact sent_at time that was observed, clearing the receipt,
 * pin_credentials and pin_adds_sent so the prepared row matches launch-release
 * readers. Nothing is changed if the stored sent_at changed meanwhile or a
 * removal exists. */
export async function freeRefusedPin(
  db: D1Database,
  operationId: string,
  expectedRequestHash: string,
  expectedSentAt: number,
  allowRunning = true,
): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT request_hash,state,provider_receipt_json,result_json FROM funded_pins WHERE operation_id=?",
    )
    .bind(operationId)
    .first<{
      request_hash: string;
      state: string;
      provider_receipt_json: string | null;
      result_json: string | null;
    }>();
  if (
    !row ||
    row.result_json !== null ||
    row.request_hash !== expectedRequestHash ||
    pinRefusalStatus(row.provider_receipt_json) === null
  )
    return false;
  if (row.state !== "uncertain" && !(allowRunning && row.state === "running"))
    return false;
  const states = allowRunning ? "('running','uncertain')" : "('uncertain')";
  const cleared =
    "EXISTS(SELECT 1 FROM funded_pins f WHERE f.operation_id=? AND f.state='prepared' AND f.provider_receipt_json IS NULL AND f.result_json IS NULL)";
  const sameSent =
    "EXISTS(SELECT 1 FROM pin_adds_sent s WHERE s.operation_id=? AND s.sent_at=?)";
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE funded_pins SET state='prepared',provider_receipt_json=NULL
         WHERE operation_id=? AND request_hash=? AND state IN ${states}
           AND result_json IS NULL AND provider_receipt_json=?
           AND EXISTS(SELECT 1 FROM pin_adds_sent s WHERE s.operation_id=funded_pins.operation_id AND s.sent_at=?)
           AND NOT EXISTS(SELECT 1 FROM video_pin_removals r WHERE r.operation_id=funded_pins.operation_id)
           AND NOT EXISTS(SELECT 1 FROM pin_returned_doubt d WHERE d.operation_id=funded_pins.operation_id)`,
      )
      .bind(
        operationId,
        expectedRequestHash,
        row.provider_receipt_json,
        expectedSentAt,
      ),
    db
      .prepare(
        `DELETE FROM pin_credentials WHERE operation_id=? AND ${cleared} AND ${sameSent}`,
      )
      .bind(operationId, operationId, operationId, expectedSentAt),
    db
      .prepare(
        `DELETE FROM pin_adds_sent WHERE operation_id=? AND sent_at=? AND ${cleared}`,
      )
      .bind(operationId, expectedSentAt, operationId),
  ]);
  return updated!.meta.changes === 1;
}

/** A returned address stays even when another post buys it in a new
 * bucket. Bind its later uses too, before reporting the terminal outcome. */
export async function keepReturned(db: D1Database, id: string, uri: string | null, source: string, role: string) {
  if (!await db.prepare(`SELECT 1 FROM pin_returned_files
      WHERE operation_id IN (?, '*') OR uri=? LIMIT 1`).bind(id, uri).first()) return;
  await db.batch([
    db.prepare(`INSERT INTO pin_returned_files(operation_id,uri,source,role) VALUES(?,?,?,?)
      ON CONFLICT(operation_id,uri) DO UPDATE SET source=excluded.source,role=excluded.role WHERE role='purchase'`)
      .bind(id, uri ?? "", source, role),
    db.prepare("INSERT OR IGNORE INTO pin_removals_impossible VALUES(?)").bind(id),
    db.prepare(`INSERT INTO video_pin_removals(operation_id,completed) VALUES(?,1)
      ON CONFLICT(operation_id) DO UPDATE SET completed=1`).bind(id),
  ]);
  return Response.json({ kept: "community_return" }, { headers: { "cache-control": "no-store" } });
}

export async function sharedRoot(db: D1Database, id: string, uri: string) {
  const { results } = await db.prepare(
    `SELECT f.provider_receipt_json,f.result_json FROM funded_pins f
     WHERE f.operation_id<>? AND f.state<>'prepared' AND json_extract(f.intent_json,'$.uri')=?
       AND NOT EXISTS(SELECT 1 FROM video_pin_removals r WHERE r.operation_id=f.operation_id)`,
  ).bind(id, uri).all<{ provider_receipt_json: string | null; result_json: string | null }>();
  return results.some(row => row.result_json !== null || pinRefusalStatus(row.provider_receipt_json) === null);
}

/** Also removes the files of songs, under the same records. */
export async function removeRoot(
  db: D1Database,
  id: string,
  cid: string,
  confirmed: boolean,
  token: string,
  send: IpfsTransport,
  now: () => number = Date.now,
) {
  insist(!await db.prepare("SELECT 1 FROM pin_returned_files WHERE operation_id IN (?, '*') OR uri=?")
    .bind(id, "ipfs://" + cid).first(), "video_unpin_pending", 503);
  const ask = (verb: "ls" | "rm") =>
    send(
      new Request(
        "https://rpc.filebase.io/api/v0/pin/" + verb + "?arg=" + cid,
        {
          method: "POST",
          headers: { authorization: "Bearer " + token },
          redirect: "manual",
          signal: AbortSignal.timeout(30000),
        },
      ),
    );
  /** The small answer to a removal, or to a question that was not answered with
   * a list. Null if it says that this root is not pinned. */
  const answer = async (verb: "ls" | "rm", response: Response) => {
    const raw = await readBounded(response, 65536, false);
    const body = object(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
    );
    if (pinMissing(response.status, body, cid)) return null;
    insist(
      response.status === 200 &&
        verb === "rm" &&
        Object.keys(body).length === 1 &&
        Object.hasOwn(body, "Pins"),
      "video_unpin_pending",
      503,
    );
    return body;
  };
  const attempted = await db
    .prepare("SELECT 1 FROM video_pin_removal_attempts WHERE operation_id=?")
    .bind(id)
    .first();
  const isRetained = async () => {
    const response = await ask("ls");
    if (response.status !== 200) return (await answer("ls", response)) !== null;
    insist(response.body, "ipfs_unavailable", 503);
    let retained = false;
    for await (const [root, pin] of pinEntries(response.body, true)) {
      if (root !== cid) continue;
      insist(object(pin).Type === "recursive", "video_unpin_pending", 503);
      retained = true;
    }
    insist(retained, "video_unpin_pending", 503);
    return true;
  };
  if (!(await isRetained())) {
    // An unobserved add can still land after a negative lookup.
    insist(
      confirmed || attempted,
      "video_pin_outcome_unknown",
      503,
    );
    return;
  }
  // Persist the positive observation before rm so even a lost reply and
  // restart can be resolved by a later negative lookup.
  await db
    .prepare(
      "INSERT INTO video_pin_removal_attempts VALUES(?) ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .run();
  // A removal without an answer can still arrive, also after a repeat has
  // succeeded. The time stays unless this very request is answered, and then
  // that of an earlier one comes back.
  const earlier = await db.prepare("SELECT sent_at FROM pin_removals_unanswered WHERE operation_id=?")
    .bind(id).first<number>("sent_at");
  await db.prepare("INSERT INTO pin_removals_unanswered VALUES(?,?) ON CONFLICT(operation_id) DO UPDATE SET sent_at=excluded.sent_at")
    .bind(id, now()).run();
  const result = await answer("rm", await ask("rm"));
  await (earlier === null
    ? db.prepare("DELETE FROM pin_removals_unanswered WHERE operation_id=?").bind(id)
    : db.prepare("UPDATE pin_removals_unanswered SET sent_at=? WHERE operation_id=?").bind(earlier, id)).run();
  insist(
    !result ||
      (Array.isArray(result.Pins) &&
        result.Pins.length === 1 &&
        result.Pins[0] === cid),
    "video_unpin_pending",
    503,
  );
  insist(!(await isRetained()), "video_unpin_pending", 503);
}

/** A removal's page names the community's settings. When they change before the
 * removal is on the chain, it needs another page, which is kept beside the
 * first one under a name and a budget of its own. */
async function isLaterPage(
  db: D1Database,
  first: string,
  page: { scope: unknown; intent: unknown },
  bytes: Uint8Array,
  config: CommunityConfig,
) {
  // Reserved before anything else of the first page is written.
  const held = await db
    .prepare("SELECT request_hash FROM spending_reservations WHERE reservation_id=? LIMIT 1")
    .bind(first + ":adds")
    .first<string>("request_hash");
  if (!held || held === hashJson(page)) return false;
  try {
    const { configurationRevision } = JSON.parse(new TextDecoder().decode(bytes)) as { configurationRevision?: unknown };
    return configurationRevision === config.configurationRevision;
  } catch {
    return false;
  }
}

/** A request about one file of a video, signed by the community's publisher. */
async function signedVideoRequest(request: Request, config: VideoPinSite, path: string) {
  insist(
    request.method === "POST" && request.url === config.app.origin + path,
    "video_pin_route_invalid",
    403,
  );
  const wire = await readBounded(new Response(request.body), VIDEO_PIN_LIMIT);
  const size = new DataView(wire.buffer).getUint32(0);
  insist(
    size > 0 && size <= 8192 && wire.length >= 4 + size,
    "video_pin_invalid",
  );
  const header = object(
    JSON.parse(new TextDecoder().decode(wire.subarray(4, 4 + size))),
  );
  const message = object(header.message),
    scope = object(message.scope),
    intent = object(message.intent);
  const role = scope.role;
  insist(
    role === "video" || role === "manifest" || role === "hidden",
    "video_pin_invalid",
  );
  insist(
    canonical(scope) ===
      canonical(videoPinScope(config, bytes32(scope.postId), role)) &&
      typeof message.expiresAt === "number" &&
      message.expiresAt > Date.now() &&
      message.expiresAt <= Date.now() + 120000 &&
      (await verifyMessage({
        address: config.publisher,
        message: hashJson(message),
        signature: header.signature as Hex,
      })),
    "video_pin_unauthorized",
    403,
  );
  return { message, scope, intent, role, bytes: wire.subarray(size + 4) } as const;
}

/** Whether the storage account in use now has the file of a video. It reads only,
 * so it waits for no pin or removal, and none waits for it. */
export async function videoHeld(
  input: CommunityPinExecutorInputs,
  send: IpfsTransport,
  request: Request,
  config: VideoPinSite,
  db: D1Database,
) {
  await input.lease.assertHeld();
  const { message, scope, intent, role, bytes } = await signedVideoRequest(request, config, VIDEO_HELD_PATH);
  insist(message.action === "held" && !bytes.length && role === "video", "video_held_invalid");
  if (await db.prepare("SELECT 1 FROM pin_returned_files WHERE operation_id=? AND lost=1").bind(hashJson(scope)).first())
    return Response.json({ storage: "unavailable" });
  const root = ipfsUri(intent.uri).slice(7),
    limit = AbortSignal.any([request.signal, AbortSignal.timeout(HELD_MS)]);
  // Without a number this is the token in use now, so a file that is only in an
  // earlier bucket is missing here.
  const storage = await input.vault.useToken((token) =>
    holdsPin(root, token, (asked) =>
      send(new Request(asked, { signal: AbortSignal.any([asked.signal, limit]) }))),
  );
  return Response.json({ storage });
}

/** The local executor serializes video pin and removal requests under its
 * installation lease. Tombstones also fence a delayed, signed add. */
export function videoPins(
  db: D1Database,
  input: CommunityPinExecutorInputs,
  send: IpfsTransport,
  pinFor: (role: VideoRole) => VideoPinDispatch,
  beforePin?: (operationId?: string) => Promise<void>,
) {
  let tail = Promise.resolve();
  async function run(
    parsed: Awaited<ReturnType<typeof signedVideoRequest>>,
    config: CommunityConfig,
    grant: OwnerBudgetGrant,
    beforePurchase: () => Promise<void>,
    readbackOnly: boolean,
  ) {
    await input.lease.assertHeld();
    const { message, scope, intent, role, bytes } = parsed;
    const first = hashJson(scope),
      later = message.action === "pin" && role === "hidden" && (await isLaterPage(db, first, { scope, intent }, bytes, config)),
      id = later ? hashJson({ scope, intent }) : first;
    const removed = async () =>
      db
        .prepare(
          "SELECT completed FROM video_pin_removals WHERE operation_id=?",
        )
        .bind(id)
        .first<{ completed: number }>();
    const row = await db
      .prepare(
        `SELECT f.intent_json,f.state,f.request_hash,f.grant_hash,f.provider_receipt_json,f.result_json,c.generation
        FROM funded_pins f
        LEFT JOIN pin_credentials c ON c.operation_id=f.operation_id WHERE f.operation_id=?`,
      )
      .bind(id)
      .first<{
        intent_json: string;
        state: string;
        request_hash: string;
        grant_hash: string;
        provider_receipt_json: string | null;
        result_json: string | null;
        generation: number | null;
      }>();
    // Copies placed by an older version kept just the missing ID.
    const missingPurchase = async () => !row && await hasDoubt(db, id);
    if (message.action === "remove") {
      insist(!bytes.length && role !== "hidden", "video_remove_invalid");
      insist(
        !row || row.intent_json === canonical(intent),
        "video_remove_changed",
        409,
      );
      await db
        .prepare(
          "INSERT INTO video_pin_removals(operation_id) VALUES(?) ON CONFLICT DO NOTHING",
        )
        .bind(id)
        .run();
      // Fence late adds first. Keep the tombstone pending without asking
      // the vault for a token, even if another post owns the same bytes.
      insist(!await missingPurchase(), "video_unpin_pending", 503);
      if ((await removed())?.completed) return Response.json({ removed: true });
      const definitelyUnstored =
        row !== null &&
        row.result_json === null &&
        pinRefusalStatus(row.provider_receipt_json) !== null;
      if (row && row.state !== "prepared" && !definitelyUnstored) {
        const uri = ipfsUri(intent.uri);
        if (!await sharedRoot(db, id, uri)) {
          insist(row.generation, "community_pin_generation_unknown", 409);
          let settled = row.state === "confirmed";
          if (!settled) {
            // The removal above lets no add start any more, so one that was sent
            // is at least this old. The time of the add itself is not known: its
            // record can be made long before it is sent.
            const now = (input.now ?? Date.now)();
            await db.prepare("INSERT INTO video_pin_removals_unconfirmed VALUES(?,?) ON CONFLICT DO NOTHING").bind(id, now).run();
            const since = await db.prepare("SELECT since FROM video_pin_removals_unconfirmed WHERE operation_id=?")
              .bind(id).first<number>("since");
            settled = since !== null && since < now - LATE_ADD_MS;
          }
          if (row.generation <= (await bucketsGone(db, input)).through) await removalImpossible(db, id);
          else await input.vault.useToken(
            (token) =>
              removeRoot(
                db,
                id,
                uri.slice(7),
                settled,
                token,
                send,
                input.now,
              ),
            await input.vault.removalGeneration(row.generation),
          );
        }
      }
      // Both kept and removed operations are completed. Record a positive
      // removal outcome atomically so losing a kept marker cannot imply one.
      await db.batch([
        db.prepare("UPDATE video_pin_removals SET completed=1 WHERE operation_id=?").bind(id),
        db.prepare(`INSERT INTO video_pin_removed(operation_id,intent)
          SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM pin_removals_impossible WHERE operation_id=?)`)
          .bind(id, canonical(intent), id),
      ]);
      return Response.json({ removed: true });
    }
    insist(
      message.action === "pin" && !(await removed()),
      "video_pin_withdrawn",
      409,
    );
    insist(!await missingPurchase(), "video_pin_outcome_unknown", 503);
    const expiresAt = message.expiresAt as number;
    insist(expiresAt > Date.now(), "video_pin_unauthorized", 403);
    const expected = await preparePin(
      bytes,
      role === "video" ? "video/mp4" : "application/json",
    );
    insist(
      canonical(expected) === canonical(intent) &&
        (role === "video" || bytes.length <= 16384),
      "video_pin_changed",
      409,
    );
    if (readbackOnly) {
      // Keep this inside the serialization tail. This path has no upload
      // payload, reservation creation or reset, even after another return.
      const result = await reconcileVideoPurchase(db, videoPinScope(config, bytes32(scope.postId), role),
        ownerBudgetKey(grant, "pin_adds").scope, input.vault, input.lease, send, canonical(expected));
      if (result.state === "pending") return Response.json({ state: "uncertain" }, { status: 202 });
      insist(result.state === "confirmed", "video_pin_outcome_unknown", 503);
      return Response.json({ retained: expected });
    }
    if (later) await db.prepare(`INSERT OR IGNORE INTO pin_returned_files(operation_id,uri,source,role)
      SELECT ?,?,source,role FROM pin_returned_files WHERE operation_id=?`).bind(id, expected.uri, first).run();
    const reservation = hashJson({ scope, intent });
    const owner = ownerBudgetKey(grant, "pin_adds");
    const pinGrant = {
      sha256: hashJson({ ...scope, role: "video-post", ...(later ? { intent } : {}) }),
      period: owner.period,
      maximumAdds: 3,
    };
    const charges = [
      { asset: "pin_adds", key: id + ":adds", amount: "1" },
      { asset: "pin_bytes", key: id + ":bytes", amount: String(bytes.length) },
    ] as const;
    const attempt = {
      scope: "release:pins:" + pinGrant.sha256,
      asset: "ipfs_add_attempts",
      period: owner.period,
    };
    const requestHash = (period: string) =>
      hashJson({ grant: { ...pinGrant, period }, intent: expected });

    // A crash can precede the funded row, even between the two owner holds.
    // Look up by operation across windows so neither bytes nor payer can drift.
    const { results: saved } = await db
      .prepare(
        `SELECT * FROM spending_reservations WHERE reservation_id IN (?,?,?)`,
      )
      .bind(id, charges[0].key, charges[1].key)
      .all<{
        reservation_id: string;
        scope: string;
        asset: string;
        period: string;
        request_hash: string;
        amount: string;
        status: string;
        actual: string | null;
      }>();
    const original =
      row &&
      saved.find(
        (r) => r.reservation_id === id && r.request_hash === row.request_hash,
      );
    if (row) {
      insist(original, "video_pin_period_changed", 409);
      insist(
        row.grant_hash === pinGrant.sha256 &&
          row.intent_json === canonical(expected) &&
          row.request_hash === requestHash(original.period),
        "funded_pin_intent_changed",
        409,
      );
      insist(
        saved.filter((r) => r.period === original.period).length === 3,
        "video_pin_budget_changed",
        409,
      );
    }
    const reconcile = row !== null && row.state !== "prepared";
    const unstored =
      row !== null &&
      row.provider_receipt_json === null &&
      row.result_json === null;
    if (row) {
      if (reconcile) pinGrant.period = original!.period;
      else if (original!.period !== owner.period)
        insist(
          role === "hidden" && row.generation === null && unstored,
          "video_pin_period_changed",
          409,
        );
    }
    for (const r of saved) {
      if (reconcile && r.period !== pinGrant.period) continue;
      const charge = charges.find((c) => c.key === r.reservation_id);
      insist(
        charge
          ? r.scope === owner.scope &&
              r.asset === charge.asset &&
              r.request_hash === reservation &&
              r.amount === charge.amount
          : r.scope === attempt.scope &&
              r.asset === attempt.asset &&
              r.request_hash === requestHash(r.period) &&
              r.amount === "1",
        "video_pin_budget_changed",
        409,
      );
      const expired = !reconcile && r.period !== owner.period;
      if (expired)
        insist(
          /^[0-9]+-[0-9]+$/.test(r.period) &&
            Number(r.period.split("-")[1]) <= grant.validFrom,
          "video_pin_period_changed",
          409,
        );
      const released =
        expired && r.period !== original?.period && r.actual === "0";
      insist(
        (r.status === "reserved" && r.actual === null) ||
          (r.status === "settled" &&
            (reconcile ? r.actual === r.amount : released)),
        "video_pin_budget_changed",
        409,
      );
    }
    const prepareExecute = async () => {
      requireOwnerGrantTime(grant);
      await beforePurchase();
      for (const charge of charges)
        await reserveOwnerBudget(
          db,
          grant,
          charge.asset,
          charge.key,
          reservation,
          charge.amount,
        );

      if (row && original && original.period !== owner.period) {
        // Keep the prepared journal intact until all successor holds exist.
        // A retry on either side of the update sees a complete bound period.
        const window = ownerWindowCondition(grant);
        const hash = requestHash(owner.period);
        await configureBudget(db, attempt, String(pinGrant.maximumAdds));
        requireOwnerGrantTime(grant);
        await reserveBudget(db, id, hash, [attempt], "1", window);
        const rebound = await db
          .prepare(
            `UPDATE funded_pins SET request_hash=?
           WHERE operation_id=? AND request_hash=? AND state='prepared'
           AND provider_receipt_json IS NULL AND result_json IS NULL
           AND NOT EXISTS(SELECT 1 FROM pin_credentials WHERE operation_id=?)
           AND ${window.clause} RETURNING operation_id`,
          )
          .bind(hash, id, row.request_hash, id, ...window.binds)
          .first();
        insist(rebound, "video_pin_period_changed", 409);
      }
      // No add can be claimed before this finishes. Retain zero settlements
      // so a restart during cleanup can resume without losing request identity.
      for (const r of saved)
        if (r.period !== owner.period && r.status === "reserved")
          await settleBudget(db, r.reservation_id, [r], "0");
    };
    const authorizeAdd = async () => {
      await beforePurchase();
      // Existing reservations can replay after expiry. A new add cannot.
      const window = ownerWindowCondition(grant);
      const current = await db
        .prepare(`SELECT 1 WHERE ${window.clause}`)
        .bind(...window.binds)
        .first();
      insist(current, window.code, 409);
      requireOwnerGrantTime(grant);
    };
    // While the post's manifest is in its ten-minute refusal pause, do not
    // re-fetch an already-confirmed video from a public gateway on wakes.
    if (role === "video" && row?.state === "confirmed") {
      const manifestId = hashJson(
        videoPinScope(config, bytes32(scope.postId), "manifest"),
      );
      const manifest = await db
        .prepare(
          `SELECT f.state,f.provider_receipt_json,f.result_json,s.sent_at
           FROM funded_pins f
           LEFT JOIN pin_adds_sent s ON s.operation_id=f.operation_id
           WHERE f.operation_id=?
             AND NOT EXISTS(SELECT 1 FROM video_pin_removals r WHERE r.operation_id=f.operation_id)`,
        )
        .bind(manifestId)
        .first<{
          state: string;
          provider_receipt_json: string | null;
          result_json: string | null;
          sent_at: number | null;
        }>();
      if (
        manifest &&
        (manifest.state === "uncertain" || manifest.state === "running") &&
        manifest.result_json === null &&
        pinRefusalStatus(manifest.provider_receipt_json) !== null
      ) {
        const now = (input.now ?? Date.now)();
        let sentAt = manifest.sent_at;
        if (sentAt === null) {
          await db
            .prepare(
              "INSERT INTO pin_adds_sent(operation_id,sent_at) VALUES(?,?) ON CONFLICT DO NOTHING",
            )
            .bind(manifestId, now)
            .run();
          sentAt = await db
            .prepare("SELECT sent_at FROM pin_adds_sent WHERE operation_id=?")
            .bind(manifestId)
            .first<number>("sent_at");
        }
        if (sentAt !== null && now - sentAt < REFUSAL_PAUSE_MS)
          return Response.json({ state: "refused" }, { status: 503 });
      }
    }
    if (reconcile && row.result_json === null && pinRefusalStatus(row.provider_receipt_json) === null &&
      await competingVideoPurchase(db, id, scope, expected))
      return Response.json({ state: "uncertain" }, { status: 202 });
    if (!reconcile) await prepareExecute();
    const nowSec = Math.floor(Date.now() / 1000);
    const liveWindow = nowSec >= grant.validFrom && nowSec < grant.expiresAt;
    const canLateReset =
      !reconcile ||
      (liveWindow &&
        (original!.period === owner.period ||
          (role === "hidden" &&
            row.result_json === null &&
            pinRefusalStatus(row.provider_receipt_json) !== null)));
    const result = await pinFor(role)(
      id,
      pinGrant,
      expected,
      bytes,
      reconcile ? "reconcile" : "execute",
      authorizeAdd,
      canLateReset,
      () => insist(expiresAt > Date.now(), "video_pin_unauthorized", 403),
    );
    if (result.state === "prepared" || result.state === "absent")
      return Response.json(result, { status: 503 });
    if (result.state !== "confirmed") {
      const latest = await db
        .prepare(
          "SELECT provider_receipt_json,result_json FROM funded_pins WHERE operation_id=?",
        )
        .bind(id)
        .first<{
          provider_receipt_json: string | null;
          result_json: string | null;
        }>();
      const refused =
        latest !== null &&
        latest.result_json === null &&
        pinRefusalStatus(latest.provider_receipt_json) !== null;
      return Response.json(refused ? { state: "refused" } : result, {
        status: refused ? 503 : 202,
      });
    }
    for (const charge of charges)
      await settleBudget(
        db,
        charge.key,
        [{ scope: owner.scope, period: pinGrant.period, asset: charge.asset }],
        charge.amount,
      );
    return Response.json({ retained: expected });
  }
  return async (
    request: Request,
    config: CommunityConfig,
    grant: OwnerBudgetGrant,
    beforePurchase: () => Promise<void>,
  ) => {
    await input.lease.assertHeld();
    const parsed = await signedVideoRequest(request, config, VIDEO_PIN_PATH);
    const id = hashJson(parsed.scope);
    const saved = parsed.role !== "hidden" && await db.prepare(
      "SELECT intent,lost FROM pin_returned_files WHERE operation_id=? AND intent IS NOT NULL",
    ).bind(id).first<{ intent: string; lost: number }>();
    const readbackOnly = !!(saved && saved.lost);
    if (parsed.message.action === "remove") {
      insist(
        !parsed.bytes.length && parsed.role !== "hidden",
        "video_remove_invalid",
      );
      const existing = await db
        .prepare("SELECT intent_json FROM funded_pins WHERE operation_id=?")
        .bind(id)
        .first<{ intent_json: string }>();
      insist(
        saved ? saved.intent === canonical(parsed.intent) : !existing || existing.intent_json === canonical(parsed.intent),
        "video_remove_changed",
        409,
      );
      const uri = ipfsUri(parsed.intent.uri);
      // A pending hide can retry after placement has inventoried both files.
      // An explicit hold or a disputed purchase still takes precedence.
      if (!readbackOnly && await db.prepare(`SELECT 1 FROM video_pin_removed d
          JOIN video_pin_removals r USING(operation_id) LEFT JOIN pin_removals_impossible k USING(operation_id)
          WHERE d.operation_id=? AND d.intent=? AND r.completed=1 AND k.operation_id IS NULL`)
        .bind(id, canonical(parsed.intent)).first()) return Response.json({ removed: true });
      const kept = await keepReturned(db, id, uri, String(parsed.scope.postId), parsed.role);
      if (kept) return kept;
      // Record removal intent durably before waiting behind an in-flight lookup.
      await db
        .prepare(
          "INSERT INTO video_pin_removals(operation_id) VALUES(?) ON CONFLICT DO NOTHING",
        )
        .bind(id)
        .run();
    } else if (parsed.message.action === "pin" && !readbackOnly) {
      // Probe an "unavailable" observation outside the serialization tail so a
      // slow Filebase outage check never stalls removals or other video requests.
      await beforePin?.(
        parsed.role === "hidden" ? undefined : id,
      );
    }
    const work = tail.then(() => run(parsed, config, grant, beforePurchase, readbackOnly));
    tail = work.then(
      () => {},
      () => {},
    );
    return work;
  };
}
