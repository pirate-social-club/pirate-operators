import { canonical, bytes32, hashJson, insist } from "../community/common.ts";
import {
  configureBudget,
  reserveBudget,
  settleBudget,
} from "../community/budgets.ts";
import {
  addPin,
  preparePin,
  reconcilePin,
  type PinIntent,
  type IpfsTransport,
} from "../community/ipfs.ts";

interface PinRow {
  operation_id: string;
  request_hash: string;
  grant_hash: string;
  intent_json: string;
  state: "prepared" | "running" | "uncertain" | "confirmed";
  provider_receipt_json: string | null;
  result_json: string | null;
}
export interface PinGrant {
  sha256: string;
  period: string;
  maximumAdds: number;
}
export type RetainedPin = Awaited<ReturnType<typeof reconcilePin>>;
export type PinStatus =
  | { state: "confirmed"; pin: RetainedPin }
  | { state: "prepared" }
  | { state: "uncertain" }
  | { state: "absent" }
  /** A file of the song was in a bucket that is gone for good. */
  | { state: "lost" };
/** HTTP status from a saved provider receipt that proves nothing was stored
 * (a complete 4xx answer other than 408), or null for any other or missing receipt. */
export function pinRefusalStatus(
  receiptJson: string | null | undefined,
): number | null {
  if (!receiptJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(receiptJson);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const { status, bodySha256 } = parsed as Record<string, unknown>;
  if (
    typeof status !== "number" ||
    !Number.isSafeInteger(status) ||
    status < 400 ||
    status > 499 ||
    status === 408
  )
    return null;
  if (typeof bodySha256 !== "string" || !/^0x[0-9a-f]{64}$/.test(bodySha256))
    return null;
  return status;
}
const isHangingRefusal = (row: {
  state: string;
  provider_receipt_json: string | null;
  result_json: string | null;
}) =>
  (row.state === "uncertain" || row.state === "running") &&
  row.result_json === null &&
  pinRefusalStatus(row.provider_receipt_json) !== null;
/** Bounded pin operation backed by one quota reservation. A complete 4xx
 * refusal (other than 408) proves nothing was stored and returns the row to
 * prepared with its receipt kept. Uncertain outcomes keep their reservation
 * and reconcile by the expected root until either confirmed or, on the local
 * executor, proved missing after LATE_ADD_MS with no removal or key rotation. */
export async function fundedPin(
  db: D1Database,
  id: string,
  grant: PinGrant,
  intent: PinIntent,
  bytes: Uint8Array,
  credential: string,
  send?: IpfsTransport,
  mode: "execute" | "reconcile" = "execute",
  claimPrepared?: () => Promise<boolean>,
): Promise<PinStatus> {
  bytes32(id);
  bytes32(grant.sha256);
  insist(
    Number.isSafeInteger(grant.maximumAdds) &&
      grant.maximumAdds >= 1 &&
      grant.maximumAdds <= 10,
    "invalid_pin_grant",
    503,
  );
  if (mode === "execute")
    insist(
      canonical(await preparePin(bytes, intent.mediaType)) ===
        canonical(intent),
      "funded_pin_input_changed",
      409,
    );
  const requestHash = hashJson({ grant, intent });
  const keys = [
    {
      scope: `release:pins:${grant.sha256}`,
      period: grant.period,
      asset: "ipfs_add_attempts",
    },
  ];
  if (mode === "execute") {
    await configureBudget(db, keys[0]!, String(grant.maximumAdds));
    await reserveBudget(db, id, requestHash, keys, "1");
    await db
      .prepare(
        "INSERT INTO funded_pins(operation_id,request_hash,grant_hash,intent_json,state,created_at) VALUES(?,?,?,?,'prepared',?) ON CONFLICT DO NOTHING",
      )
      .bind(id, requestHash, grant.sha256, canonical(intent), Date.now())
      .run();
  } else {
    const prior = await db
      .prepare(
        "SELECT request_hash,state,provider_receipt_json,result_json FROM funded_pins WHERE operation_id=?",
      )
      .bind(id)
      .first<{
        request_hash: string;
        state: string;
        provider_receipt_json: string | null;
        result_json: string | null;
      }>();
    if (!prior) return { state: "absent" };
    insist(
      prior.request_hash === requestHash,
      "funded_pin_intent_changed",
      409,
    );
    if (prior.state === "prepared") return { state: "absent" };
    if (isHangingRefusal(prior)) {
      await db
        .prepare(
          "UPDATE funded_pins SET state='prepared' WHERE operation_id=? AND state IN ('running','uncertain') AND result_json IS NULL AND provider_receipt_json=?",
        )
        .bind(id, prior.provider_receipt_json)
        .run();
      return { state: "absent" };
    }
  }
  const load = async () => {
    const row = await db
      .prepare("SELECT * FROM funded_pins WHERE operation_id=?")
      .bind(id)
      .first<PinRow>();
    insist(
      row &&
        row.request_hash === requestHash &&
        row.grant_hash === grant.sha256 &&
        row.intent_json === canonical(intent),
      "funded_pin_intent_changed",
      409,
    );
    return row;
  };
  let row = await load();
  if (mode === "execute" && isHangingRefusal(row)) {
    await db
      .prepare(
        "UPDATE funded_pins SET state='prepared' WHERE operation_id=? AND state IN ('running','uncertain') AND result_json IS NULL AND provider_receipt_json=?",
      )
      .bind(id, row.provider_receipt_json)
      .run();
    row = await load();
  }
  if (row.state === "confirmed") {
    insist(row.result_json, "funded_pin_receipt_missing", 503);
    try {
      await reconcilePin(intent, credential, send);
    } catch {
      return { state: "uncertain" };
    }
    await settleBudget(db, id, keys, "1");
    return {
      state: "confirmed",
      pin: JSON.parse(row.result_json) as RetainedPin,
    };
  }
  const claim =
    claimPrepared ??
    (() =>
      db
        .prepare(
          "UPDATE funded_pins SET state='running',provider_receipt_json=NULL WHERE operation_id=? AND state='prepared' RETURNING operation_id",
        )
        .bind(id)
        .first());
  const claimed =
    mode === "execute" && row.state === "prepared" && (await claim());
  let refusalReceipt: string | null = null;
  try {
    const pin = claimed
      ? await addPin(
          intent,
          bytes,
          credential,
          async (receipt) => {
            // Provider text is untrusted and may echo a bearer credential.
            const saved = canonical(claimPrepared ? {status:receipt.status, bodySha256:receipt.bodySha256} : receipt);
            await db
              .prepare(
                "UPDATE funded_pins SET provider_receipt_json=? WHERE operation_id=? AND provider_receipt_json IS NULL",
              )
              .bind(saved, id)
              .run();
            const retained = await db
              .prepare(
                "SELECT provider_receipt_json FROM funded_pins WHERE operation_id=?",
              )
              .bind(id)
              .first<{ provider_receipt_json: string }>();
            insist(
              retained?.provider_receipt_json === saved,
              "funded_pin_provider_receipt_changed",
              409,
            );
            if (pinRefusalStatus(saved) !== null) refusalReceipt = saved;
          },
          send,
        )
      : await reconcilePin(intent, credential, send);
    await db
      .prepare(
        "UPDATE funded_pins SET state='confirmed',result_json=? WHERE operation_id=? AND state IN ('running','uncertain')",
      )
      .bind(canonical(pin), id)
      .run();
    const saved = await load();
    insist(
      saved.state === "confirmed" && saved.result_json,
      "funded_pin_result_uncommitted",
      503,
    );
    await settleBudget(db, id, keys, "1");
    return {
      state: "confirmed",
      pin: JSON.parse(saved.result_json) as RetainedPin,
    };
  } catch {
    if (claimed) {
      if (refusalReceipt !== null) {
        await db
          .prepare(
            "UPDATE funded_pins SET state='prepared' WHERE operation_id=? AND state='running' AND provider_receipt_json=?",
          )
          .bind(id, refusalReceipt)
          .run();
        return { state: "prepared" };
      }
      await db
        .prepare(
          "UPDATE funded_pins SET state='uncertain' WHERE operation_id=? AND state='running'",
        )
        .bind(id)
        .run();
    }
    return { state: "uncertain" };
  }
}
