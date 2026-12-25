/** Refuse to stop or replace a paid Live writer while its state still holds work
 * that only the running generation may finish. Reads private snapshots and
 * changes nothing. The chain is not consulted, so a payment sent for an expired
 * quote is not detected here; its row stays in place for the successor. */
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { listSqliteFiles } from "./web2-host-inspect.ts";
import { allPaidOrdersReleased, paidLiveSnapshot, unreadableReason, type PaidOrder } from "./web2-live-paid-release.ts";
import { readPrivateSecretText, selectsPaidLive, type Web2PaidLive } from "./web2-live-release.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { LOST_LIVE } from "../../services/return-hold-file.ts";

const UNAVAILABLE = "web2_live_paid_state_unavailable";
const UNSETTLED = "web2_live_paid_replay_unsettled";
const FREE_UNAVAILABLE = "web2_live_state_unavailable";
/** A broadcast sends media every few seconds. */
const SILENT_MS = 600_000;
const APPLICATION_TABLES = ["native_application_original", "_pirate_linux_migrations", "_pirate_web2_schema"];

function inspect(db: DatabaseSync, live: Web2PaidLive, feedOwner: string, now: number) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  if (!APPLICATION_TABLES.every(name => tables.has(name))) return undefined;
  const any = (sql: string, ...values: (string | number)[]) =>
    db.prepare(`SELECT EXISTS (${sql}) AS found`).get(...values)!.found === 1;
  const refuse = (refusal: string) => ({ refusal, purchases: [] as PaidOrder[], quoteOpen: false });
  if (any("SELECT 1 FROM live_broadcasts WHERE NOT json_valid(broadcast_json)")) return refuse(UNAVAILABLE);
  // Never change the writer under an order that is still open. After a return with
  // a new writer the old orders keep their owner. Those that ended or expired need
  // nobody, and the return itself settled the others.
  const identity = [live.paidOwner.toLowerCase(), live.hostWallet.toLowerCase()] as const;
  const settled = tables.has("karaoke_state")
    ? `AND NOT EXISTS (SELECT 1 FROM karaoke_state WHERE key='${LOST_LIVE}'||o.nonce)` : "";
  if (any(`SELECT 1 FROM live_paid_orders o WHERE (lower(o.owner)<>? OR lower(o.host_wallet)<>?)
      AND (o.tx IS NOT NULL OR o.expires_ms>?) ${settled} AND NOT EXISTS (SELECT 1 FROM live_broadcasts b
        WHERE b.community_id=o.community_id AND b.setup_id=o.setup_id AND b.admission_state='ended')`, ...identity, now) ||
    // The key file may have been replaced at the same signed path.
    any("SELECT 1 FROM live_swarm_publications WHERE replace(lower(feed_owner),'0x','')<>?", feedOwner))
    return refuse("web2_live_paid_state_mismatch");
  if (any("SELECT 1 FROM live_broadcasts WHERE admission_state IN ('preparing','live')"))
    return refuse("web2_live_paid_capture_active");
  // A final sequence closes intake and nothing resumes an unpublished broadcast,
  // so events left behind by either are inert.
  if (any(`SELECT 1 FROM live_swarm_publication_events e
      LEFT JOIN live_swarm_publications p ON p.community_id=e.community_id AND p.broadcast_id=e.broadcast_id
      LEFT JOIN live_broadcasts b ON b.community_id=e.community_id AND b.broadcast_id=e.broadcast_id
      WHERE e.status IN ('pending','uploading') AND p.final_sequence IS NULL
        AND COALESCE(b.admission_state,'')<>'unpublished'`))
    return refuse(UNSETTLED);
  // Older releases leave expired replays pending. A stopped service cannot
  // run recovery between upgrade checks. Leave the database unchanged here.
  // A replay that nothing has begun to close waits for no running work: all of it is stored, and the
  // new release closes it. This check comes with that release. One that could not be closed by the
  // installed release must not keep out its own repair. A saved close or a feed write whose outcome
  // is unknown still belongs to the running release. Only what recovery really goes on with may pass.
  const validUntil = `COALESCE(json_type(broadcast_json,'$.replayUntilMs')='integer'
    AND json_extract(broadcast_json,'$.replayUntilMs') BETWEEN 1 AND 8640000000000000,0)`;
  const replays = db.prepare(`SELECT CASE WHEN admission_state='ended'
      AND json_type(broadcast_json,'$.replayUntilMs') IN ('integer','real')
      THEN json_extract(broadcast_json,'$.replayUntilMs') END AS until FROM live_broadcasts
    b WHERE COALESCE(json_extract(broadcast_json,'$.replayPending'),0)<>0
      AND NOT (admission_state='ended' AND COALESCE(json_type(broadcast_json,'$.recovery'),'')='object'
        AND json_type(broadcast_json,'$.recovery.intent') IS NULL AND ${validUntil}
        AND json_extract(broadcast_json,'$.replayPending')=1
        AND COALESCE(json_extract(broadcast_json,'$.endReason'),'')='grace_expired'
        AND EXISTS (SELECT 1 FROM live_swarm_publications p
          WHERE p.community_id=b.community_id AND p.broadcast_id=b.broadcast_id AND p.final_sequence IS NULL)
        AND NOT EXISTS (SELECT 1 FROM live_swarm_publication_events e
          WHERE e.community_id=b.community_id AND e.broadcast_id=b.broadcast_id AND e.kind='playlist'
            AND e.feed_index IS NOT NULL AND e.status<>'confirmed'))`).all().map(row => row.until);
  if (replays.length) {
    // Never repeat a stored value that is not a valid time.
    const valid = replays.every((until): until is number =>
      typeof until === "number" && Number.isSafeInteger(until) && until > 0 && until <= 8_640_000_000_000_000);
    if (!valid) return refuse(UNSETTLED);
    const until = replays.reduce((latest, next) => Math.max(latest, next), 0);
    if (until > now) return refuse(`${UNSETTLED}: replay pending until ${new Date(until).toISOString()} (replayUntilMs ${until})`);
  }
  const unused = `FROM live_paid_orders o WHERE lower(o.owner)=? AND lower(o.host_wallet)=?
    AND NOT EXISTS (SELECT 1 FROM live_broadcasts b WHERE b.community_id=o.community_id AND b.setup_id=o.setup_id AND b.admission_state<>'unpublished')`;
  const purchases = db.prepare(`SELECT o.community_id AS communityId, o.setup_id AS setupId, o.nonce AS "order", o.tx
    ${unused} AND o.tx IS NOT NULL`).all(...identity).map(row => ({ ...row }) as unknown as PaidOrder);
  return { refusal: undefined, purchases, quoteOpen: any(`SELECT 1 ${unused} AND o.tx IS NULL AND o.expires_ms>?`, ...identity, now) };
}

export async function requireSettledPaidLive(
  policy: Pick<Web2RuntimeBindingPolicy, "live" | "graph" | "target">, now: number,
): Promise<void> {
  const { live } = policy;
  if (!selectsPaidLive(live)) return;
  const key = await readPrivateSecretText(live.feedKeyFile, 4096);
  let feedOwner: string;
  try {
    feedOwner = privateKeyToAccount(("0x" + key.replace(/^0x/, "")) as Hex).address.slice(2).toLowerCase();
  } catch {
    throw new Error("web2_live_feed_key_invalid");
  }
  const { database, objects } = policy.graph.stateRoots;
  let state: NonNullable<ReturnType<typeof inspect>>;
  try {
    assert(Number.isSafeInteger(now) && now > 0 && database, UNAVAILABLE);
    const found = [];
    for (const path of await listSqliteFiles(database, "paid_live", "database")) {
      const result = await paidLiveSnapshot(path, "database", policy.target.maintenanceDirectory, db => inspect(db, live, feedOwner, now));
      if (result) found.push(result);
    }
    assert(found.length === 1, UNAVAILABLE);
    state = found[0]!;
  } catch (error) {
    // Database errors can quote stored values. Never repeat them.
    throw new Error(UNAVAILABLE, { cause: unreadableReason(error) });
  }
  if (state.refusal) throw new Error(state.refusal);
  if (state.purchases.length &&
      !(objects && await allPaidOrdersReleased(objects, policy.graph.durableScope, state.purchases, now, policy.target.maintenanceDirectory)))
    throw new Error("web2_live_paid_purchase_outstanding");
  if (state.quoteOpen) throw new Error("web2_live_paid_quote_open");
}

/** Refuse to stop a site while a free live is prepared or on air. Its broadcast
 * ends for good after 40 seconds without the site, and an upgrade takes longer.
 * Asked last before the stop and at once after it, while going back still saves
 * the live. The running site ends an abandoned live by itself, but only if its
 * page sent heartbeats. Without them it counts while its media still arrives. */
export async function requireNoFreeLive(
  policy: Pick<Web2RuntimeBindingPolicy, "live" | "graph" | "target">, now: number,
): Promise<void> {
  const { live } = policy;
  if (!live?.enabled || selectsPaidLive(live)) return;
  const { database } = policy.graph.stateRoots;
  const found: boolean[] = [];
  try {
    assert(database, FREE_UNAVAILABLE);
    for (const path of await listSqliteFiles(database, "live", "database")) {
      const active = await paidLiveSnapshot(path, "database", policy.target.maintenanceDirectory, db => {
        const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
        if (!APPLICATION_TABLES.every(name => tables.has(name))) return undefined;
        return db.prepare(`SELECT EXISTS (SELECT 1 FROM live_broadcasts b
          WHERE admission_state IN ('preparing','live')
            AND (CASE WHEN json_valid(broadcast_json) THEN json_type(broadcast_json,'$.hostCapture') END IS NOT NULL
              OR MAX(created_at_ms, COALESCE((SELECT MAX(received_at_ms) FROM live_swarm_publication_events e
                WHERE e.community_id=b.community_id AND e.broadcast_id=b.broadcast_id),0)) > ?)) AS found`)
          .get(now - SILENT_MS)!.found === 1;
      });
      if (active !== undefined) found.push(active);
    }
    assert(found.length === 1, FREE_UNAVAILABLE);
  } catch (error) {
    // Database errors can quote stored values. Never repeat them.
    throw new Error(FREE_UNAVAILABLE, { cause: unreadableReason(error) });
  }
  if (found[0]) throw new Error("web2_live_capture_active");
}
