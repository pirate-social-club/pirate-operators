import assert from "node:assert/strict";
import {
  bytes32,
  canonical,
  exact,
  hashJson,
  insist,
  integer,
  object,
} from "../../packages/community/common.ts";
import { settleBudget } from "../../packages/community/budgets.ts";
import {
  publicGateways,
  type IpfsTransport,
  type PinIntent,
} from "../../packages/community/ipfs.ts";
import { pinEntries } from "../../packages/community/pin-list.ts";
import { ipfsUri } from "../../packages/community/manifest-core.ts";
import type { videoPinScope } from "../../packages/community-media/video-pin.ts";
import { fundedPin } from "../../packages/release/pin-operations.ts";
import type { OperationLease } from "./backend-state.ts";
import { bucketOf, type CommunityMediaStorage } from "./community-media-storage.ts";
import { pinRefusalStatus } from "./pin-refusal.ts";

interface Hold {
  reservation_id: string;
  scope: string;
  asset: string;
  period: string;
  request_hash: string;
  amount: string;
  status: string;
  actual: string | null;
}

// Only allow the exact lookup and independent retrieval. HTTP 202, even
// with plausible JSON, is not a final retention or retrieval response.
function readback(
  cid: string,
  lease: OperationLease,
  send: IpfsTransport,
): IpfsTransport {
  return async (request) => {
    await lease.assertHeld();
    const lookup =
      request.method === "POST" &&
      request.url === "https://rpc.filebase.io/api/v0/pin/ls?arg=" + cid;
    assert(
      lookup ||
        (request.method === "GET" &&
          !request.headers.has("authorization") &&
          publicGateways.some(
            (origin) => request.url === origin + "/ipfs/" + cid,
          )),
    );
    const response = await send(request);
    if (response.status !== 200) {
      await response.body?.cancel();
      throw Error("pin_readback_unconfirmed");
    }
    if (!lookup) return response;
    assert(response.body);
    let pin: unknown;
    for await (const [root, found] of pinEntries(response.body, true))
      if (root === cid) pin = found;
    assert(pin !== undefined);
    return Response.json({ Keys: { [cid]: pin } });
  };
}

// A copy can contain the other post's intent before its purchase exists.
// A later copy can retain the address even after losing the purchase row.
export async function competingVideoPurchase(db: D1Database, id: string, uri: string, hasInventory = true) {
  if (hasInventory && await db.prepare("SELECT 1 FROM pin_returned_files WHERE operation_id<>? AND uri=?")
    .bind(id, uri).first()) return true;
  return !!await db.prepare(
    `SELECT 1 FROM funded_pins WHERE operation_id<>? AND state<>'prepared'
      AND ? IN (
        json_extract(CASE WHEN json_valid(intent_json) THEN intent_json END,'$.uri'),
        json_extract(CASE WHEN json_valid(result_json) THEN result_json END,'$.uri')
      )`,
  ).bind(id, uri).first();
}

/** The stopped host holds the exclusive service lease. This operation never
 * creates a row, claims a prepared add, or adopts the current vault generation. */
export async function reconcileVideoPurchase(
  db: D1Database,
  scope: ReturnType<typeof videoPinScope>,
  owner: string,
  vault: CommunityMediaStorage,
  lease: OperationLease,
  send: IpfsTransport,
  returnedIntent?: string,
) {
  const id = hashJson(scope);
  if (
    await db
      .prepare("SELECT 1 FROM video_pin_removals WHERE operation_id=?")
      .bind(id)
      .first()
  )
    return { state: "withdrawn" } as const;
  const row = await db
    .prepare(
      `
    SELECT f.*, c.generation FROM funded_pins f LEFT JOIN pin_credentials c USING(operation_id)
    WHERE f.operation_id=?`,
    )
    .bind(id)
    .first<{
      state: string;
      generation: number | null;
      intent_json: string;
      grant_hash: string;
      request_hash: string;
      result_json: string | null;
      provider_receipt_json: string | null;
    }>();
  if (!row) return { state: "absent" } as const;
  // The operator and the publishing worker can resolve only the dispatch
  // captured at placement. An older journal may predate returned files.
  let bucket: string | undefined;
  const hasInventory = !!await db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pin_returned_files'").first();
  if (returnedIntent || (hasInventory &&
    await db.prepare("SELECT 1 FROM pin_returned_files WHERE operation_id=? AND lost=1").bind(id).first()
  )) {
    const saved = await db.prepare(`SELECT r.bucket FROM pin_returned_readbacks r
      JOIN pin_returned_files a USING(operation_id) JOIN pin_returned_doubt USING(operation_id)
      JOIN pin_credentials c USING(operation_id) JOIN pin_storage_buckets b USING(operation_id)
      JOIN pin_adds_sent s USING(operation_id)
      WHERE r.operation_id=? AND a.lost=1 AND a.intent=? AND r.request_hash=?
        AND c.generation=r.generation AND b.bucket=r.bucket AND s.sent_at=r.sent_at
        AND r.provider_receipt_json IS ? AND c.generation>COALESCE((SELECT max(through) FROM pin_buckets_gone),0)`)
      .bind(id, row.intent_json, row.request_hash, row.provider_receipt_json).first<{ bucket: string }>();
    insist(saved && (!returnedIntent || returnedIntent === row.intent_json), "video_pin_outcome_unknown", 503);
    bucket = saved.bucket;
  }
  assert((row.state === "confirmed") === (row.result_json !== null));
  if (row.state === "prepared") {
    assert(row.provider_receipt_json === null);
    return { state: "prepared" } as const;
  }
  assert(["running", "uncertain", "confirmed"].includes(row.state));
  const generation = integer(row.generation, 1, Number.MAX_SAFE_INTEGER);
  const intent = JSON.parse(row.intent_json) as PinIntent;
  exact(object(intent), ["uri", "sha256", "byteLength", "mediaType"]);
  const cid = ipfsUri(intent.uri).slice(7);
  bytes32(intent.sha256);
  const video = scope.role === "video";
  integer(intent.byteLength, 1, video ? 32 * 1024 * 1024 : 16384);
  assert(intent.mediaType === (video ? "video/mp4" : "application/json"));
  assert.equal(canonical(intent), row.intent_json);
  if (row.result_json !== null) {
    const saved = object(JSON.parse(row.result_json));
    const { retained, gateway, verifiedAt, ...original } = saved;
    assert(
      retained === true && publicGateways.some((value) => value === gateway),
    );
    integer(verifiedAt, 1, Number.MAX_SAFE_INTEGER);
    assert.equal(canonical(original), row.intent_json);
  }
  const sha256 = hashJson({ ...scope, role: "video-post" });
  assert.equal(row.grant_hash, sha256);
  const { results } = await db
    .prepare(
      `
    SELECT * FROM spending_reservations WHERE reservation_id IN (?,?,?)`,
    )
    .bind(id, id + ":adds", id + ":bytes")
    .all<Hold>();
  const attempts = results.filter(
    (r) => r.reservation_id === id && r.request_hash === row.request_hash,
  );
  assert.equal(attempts.length, 1);
  const period = attempts[0]!.period;
  assert(/^[0-9]+-[0-9]+$/.test(period));
  const grant = { sha256, period, maximumAdds: 3 };
  assert.equal(hashJson({ grant, intent }), row.request_hash);
  const reservation = hashJson({ scope, intent });
  const charges = [
    {
      key: id,
      scope: "release:pins:" + sha256,
      asset: "ipfs_add_attempts",
      hash: row.request_hash,
      amount: "1",
    },
    {
      key: id + ":adds",
      scope: owner,
      asset: "pin_adds",
      hash: reservation,
      amount: "1",
    },
    {
      key: id + ":bytes",
      scope: owner,
      asset: "pin_bytes",
      hash: reservation,
      amount: String(intent.byteLength),
    },
  ];
  const saved = results.filter((r) => r.period === period);
  assert.equal(saved.length, 3);
  assert(
    results.every(
      (r) =>
        r.period === period ||
        (scope.role === "hidden" && r.status === "settled" && r.actual === "0"),
    ),
  );
  for (const charge of charges) {
    const r = saved.find((r) => r.reservation_id === charge.key);
    assert(
      r &&
        r.scope === charge.scope &&
        r.asset === charge.asset &&
        r.request_hash === charge.hash &&
        r.amount === charge.amount &&
        ((r.status === "reserved" && r.actual === null) ||
          (row.state === "confirmed" &&
            r.status === "settled" &&
            r.actual === r.amount)),
      "pin_hold_changed",
    );
  }
  if (!returnedIntent && row.state === "confirmed" && saved.every((r) => r.status === "settled"))
    return { state: "already_confirmed" } as const;
  // Matching bytes can belong to a different purchase outside this journal.
  if (
    row.result_json === null &&
    pinRefusalStatus(row.provider_receipt_json) !== null
  )
    return { state: "refused" } as const;
  if (await competingVideoPurchase(db, id, intent.uri, hasInventory))
    return { state: "shared_root" } as const;
  // Reconcile mode reads the journal and fetches the content independently.
  // No upload payload is available to this command.
  const result = await vault.useToken(
    (token) => {
      if (bucket !== undefined) insist(bucketOf(token) === bucket, "video_pin_outcome_unknown", 503);
      return fundedPin(
        db,
        id,
        grant,
        intent,
        new Uint8Array(),
        token,
        readback(cid, lease, send),
        "reconcile",
      );
    },
    generation,
  );
  if (result.state !== "confirmed") return { state: "pending" } as const;
  await lease.assertHeld();
  for (const charge of charges.slice(1))
    await settleBudget(
      db,
      charge.key,
      [{ scope: charge.scope, period, asset: charge.asset }],
      charge.amount,
    );
  return { state: "confirmed" } as const;
}
