import { verifyMessage, type Hex } from "viem";
import {
  bytes32,
  canonical,
  hashJson,
  insist,
  object,
} from "../../packages/community/common.ts";
import { settleBudget } from "../../packages/community/budgets.ts";
import type { CommunityConfig } from "../../packages/community/config-manifest.ts";
import {
  preparePin,
  readBounded,
  type IpfsTransport,
} from "../../packages/community/ipfs.ts";
import { ipfsUri } from "../../packages/community/manifest-core.ts";
import {
  VIDEO_PIN_LIMIT,
  VIDEO_PIN_PATH,
  videoPinScope,
} from "../../packages/community-media/video-pin.ts";
import {
  ownerBudgetKey,
  reserveOwnerBudget,
  ownerWindowCondition,
  requireOwnerGrantTime,
  type OwnerBudgetGrant,
} from "../../packages/release/owner-grant.ts";
import type {
  CommunityPinExecutor,
  CommunityPinExecutorInputs,
} from "./community-publication-pins.ts";

export const videoPinSchema = `CREATE TABLE IF NOT EXISTS video_pin_removals(
  operation_id TEXT PRIMARY KEY, completed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS video_pin_removal_attempts(
  operation_id TEXT PRIMARY KEY
);`;

async function removeRoot(
  db: D1Database,
  id: string,
  cid: string,
  confirmed: boolean,
  token: string,
  send: IpfsTransport,
) {
  const rpc = async (verb: "ls" | "rm") => {
    const response = await send(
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
    const raw = await readBounded(response, verb === "ls" ? 1024 * 1024 : 65536, false);
    const body = object(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)),
    );
    // Only a structured, root-specific lookup error is negative evidence.
    // A removal error still needs a separate readback.
    if (
      response.status === 500 &&
      body.Type === "error" &&
      body.Code === 0 &&
      Object.keys(body).length === 3 &&
      (body.Message === `path '/ipfs/${cid}' is not pinned` ||
        body.Message === `path '${cid}' is not pinned` ||
        (verb === "rm" && body.Message === "not pinned or pinned indirectly"))
    )
      return null;
    insist(
      response.status === 200 &&
        Object.keys(body).length === 1 &&
        Object.hasOwn(body, verb === "ls" ? "Keys" : "Pins"),
      "video_unpin_pending",
      503,
    );
    return body;
  };
  const attempted = await db
    .prepare("SELECT 1 FROM video_pin_removal_attempts WHERE operation_id=?")
    .bind(id)
    .first();
  const retained = async (afterAttempt: boolean) => {
    const result = await rpc("ls");
    if (!result) return false;
    const keys = object(result.Keys);
    if (!Object.hasOwn(keys, cid)) {
      // A filtered lookup returning only unrelated roots is ambiguous on
      // its own. Some providers return a bucket listing even with arg set.
      const others = Object.entries(keys);
      insist(!others.length || afterAttempt, "video_unpin_pending", 503);
      for (const [other, pin] of others) {
        ipfsUri("ipfs://" + other);
        const type = object(pin).Type;
        insist(
          type === "recursive" || type === "direct" || type === "indirect",
          "video_unpin_pending",
          503,
        );
      }
      return false;
    }
    insist(object(keys[cid]).Type === "recursive", "video_unpin_pending", 503);
    return true;
  };
  if (!(await retained(!!attempted))) {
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
  const result = await rpc("rm");
  insist(
    !result ||
      (Array.isArray(result.Pins) &&
        result.Pins.length === 1 &&
        result.Pins[0] === cid),
    "video_unpin_pending",
    503,
  );
  insist(!(await retained(true)), "video_unpin_pending", 503);
}

/** The local executor serializes video pin and removal requests under its
 * installation lease. Tombstones also fence a delayed, signed add. */
export function videoPins(
  db: D1Database,
  input: CommunityPinExecutorInputs,
  send: IpfsTransport,
  pin: CommunityPinExecutor["pin"],
) {
  let tail = Promise.resolve();
  async function run(
    request: Request,
    config: CommunityConfig,
    grant: OwnerBudgetGrant,
    beforePurchase: () => Promise<void>,
  ) {
    await input.lease.assertHeld();
    insist(
      request.method === "POST" &&
        request.url === config.app.origin + VIDEO_PIN_PATH,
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
    const id = hashJson(scope),
      bytes = wire.subarray(size + 4);
    const removed = async () =>
      db
        .prepare(
          "SELECT completed FROM video_pin_removals WHERE operation_id=?",
        )
        .bind(id)
        .first<{ completed: number }>();
    const row = await db
      .prepare(
        `SELECT f.intent_json,f.state,f.request_hash,c.generation FROM funded_pins f
        LEFT JOIN pin_credentials c ON c.operation_id=f.operation_id WHERE f.operation_id=?`,
      )
      .bind(id)
      .first<{
        intent_json: string;
        state: string;
        request_hash: string;
        generation: number | null;
      }>();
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
      if ((await removed())?.completed) return Response.json({ removed: true });
      if (row && row.state !== "prepared") {
        const uri = ipfsUri(intent.uri);
        const shared = await db
          .prepare(
            `SELECT 1 FROM funded_pins f
          WHERE f.operation_id<>? AND f.state<>'prepared' AND json_extract(f.intent_json,'$.uri')=?
          AND NOT EXISTS(SELECT 1 FROM video_pin_removals r WHERE r.operation_id=f.operation_id)`,
          )
          .bind(id, uri)
          .first();
        if (!shared) {
          insist(row.generation, "community_pin_generation_unknown", 409);
          await input.vault.useToken(
            (token) =>
              removeRoot(
                db,
                id,
                uri.slice(7),
                row.state === "confirmed",
                token,
                send,
              ),
            row.generation,
          );
        }
      }
      await db
        .prepare(
          "UPDATE video_pin_removals SET completed=1 WHERE operation_id=?",
        )
        .bind(id)
        .run();
      return Response.json({ removed: true });
    }
    insist(
      message.action === "pin" && !(await removed()),
      "video_pin_withdrawn",
      409,
    );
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
    const reservation = hashJson({ scope, intent });
    const owner = ownerBudgetKey(grant, "pin_adds");
    const pinGrant = {
      sha256: hashJson({ ...scope, role: "video-post" }),
      period: owner.period,
      maximumAdds: 3,
    };
    const charges = [
      { asset: "pin_adds", key: id + ":adds", amount: "1" },
      { asset: "pin_bytes", key: id + ":bytes", amount: String(bytes.length) },
    ] as const;
    const reconcile = row !== null && row.state !== "prepared";
    if (row) {
      // The funded request hash binds the original period. Never create
      // replacement reservations under today's grant during reconciliation.
      const period = await db
        .prepare(
          `SELECT period FROM spending_reservations WHERE reservation_id=? AND
          scope=? AND asset='ipfs_add_attempts' AND request_hash=? AND amount='1'`,
        )
        .bind(id, "release:pins:" + pinGrant.sha256, row.request_hash)
        .first<string>("period");
      insist(
        period && (reconcile || period === owner.period),
        "video_pin_period_changed",
        409,
      );
      pinGrant.period = period;
      insist(
        row.request_hash === hashJson({ grant: pinGrant, intent: expected }),
        "funded_pin_intent_changed",
        409,
      );
      for (const charge of charges) {
        const saved = await db
          .prepare(
            `SELECT status FROM spending_reservations WHERE reservation_id=? AND
          scope=? AND period=? AND asset=? AND request_hash=? AND amount=?`,
          )
          .bind(
            charge.key,
            owner.scope,
            period,
            charge.asset,
            reservation,
            charge.amount,
          )
          .first<string>("status");
        insist(
          saved === "reserved" || (reconcile && saved === "settled"),
          "video_pin_budget_changed",
          409,
        );
      }
    }
    if (!reconcile) {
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
    }
    const result = await pin(
      id,
      pinGrant,
      expected,
      bytes,
      reconcile ? "reconcile" : "execute",
      async () => {
        await beforePurchase();
        // Existing reservations can replay after expiry. A new add cannot.
        const window = ownerWindowCondition(grant);
        const current = await db
          .prepare(`SELECT 1 WHERE ${window.clause}`)
          .bind(...window.binds)
          .first();
        insist(current, window.code, 409);
        requireOwnerGrantTime(grant);
      },
    );
    if (result.state !== "confirmed")
      return Response.json(result, { status: 202 });
    for (const charge of charges)
      await settleBudget(
        db,
        charge.key,
        [{ scope: owner.scope, period: pinGrant.period, asset: charge.asset }],
        charge.amount,
      );
    return Response.json({ retained: expected });
  }
  return (...args: Parameters<typeof run>) => {
    const work = tail.then(() => run(...args));
    tail = work.then(
      () => {},
      () => {},
    );
    return work;
  };
}
