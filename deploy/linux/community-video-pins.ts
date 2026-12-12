import { verifyMessage, type Hex } from "viem";
import {
  bytes32,
  canonical,
  hashJson,
  insist,
  object,
} from "../../packages/community/common.ts";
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
  settleOwnerBudget,
  type OwnerBudgetGrant,
} from "../../packages/release/owner-grant.ts";
import type {
  CommunityPinExecutor,
  CommunityPinExecutorInputs,
} from "./community-publication-pins.ts";

export const videoPinSchema = `CREATE TABLE IF NOT EXISTS video_pin_removals(
  operation_id TEXT PRIMARY KEY, completed INTEGER NOT NULL DEFAULT 0
);`;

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
    if (message.action === "remove") {
      insist(!bytes.length && role !== "hidden", "video_remove_invalid");
      const row = await db
        .prepare(
          `SELECT f.intent_json,f.state,c.generation FROM funded_pins f
        LEFT JOIN pin_credentials c ON c.operation_id=f.operation_id WHERE f.operation_id=?`,
        )
        .bind(id)
        .first<{
          intent_json: string;
          state: string;
          generation: number | null;
        }>();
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
          WHERE f.operation_id<>? AND json_extract(f.intent_json,'$.uri')=?
          AND NOT EXISTS(SELECT 1 FROM video_pin_removals r WHERE r.operation_id=f.operation_id)`,
          )
          .bind(id, uri)
          .first();
        if (!shared) {
          insist(row.generation, "community_pin_generation_unknown", 409);
          await input.vault.useToken(async (token) => {
            const cid = uri.slice(7);
            const rpc = (verb: string) =>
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
            const retained = async () =>
              Object.hasOwn(
                object(
                  object(
                    JSON.parse(
                      new TextDecoder().decode(
                        await readBounded(await rpc("ls"), 65536),
                      ),
                    ),
                  ).Keys,
                ),
                cid,
              );
            if (await retained()) {
              const result = await rpc("rm");
              insist(
                result.ok && !(await retained()),
                "video_unpin_pending",
                503,
              );
            } else
              insist(
                row.state === "confirmed",
                "video_pin_outcome_unknown",
                503,
              );
          }, row.generation);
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
    await beforePurchase();
    const reservation = hashJson({ scope, intent });
    await reserveOwnerBudget(
      db,
      grant,
      "pin_adds",
      id + ":adds",
      reservation,
      "1",
    );
    await reserveOwnerBudget(
      db,
      grant,
      "pin_bytes",
      id + ":bytes",
      reservation,
      String(bytes.length),
    );
    const result = await pin(
      id,
      {
        sha256: hashJson({ ...scope, role: "video-post" }),
        period: ownerBudgetKey(grant, "songs").period,
        maximumAdds: 3,
      },
      expected,
      bytes,
      "execute",
      beforePurchase,
    );
    if (result.state !== "confirmed")
      return Response.json(result, { status: 202 });
    await settleOwnerBudget(db, grant, "pin_adds", id + ":adds", "1");
    await settleOwnerBudget(
      db,
      grant,
      "pin_bytes",
      id + ":bytes",
      String(bytes.length),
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
