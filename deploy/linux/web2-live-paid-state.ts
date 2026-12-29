/** Refuse to stop or replace a paid Live writer while its state still holds work
 * that only the running generation may finish. Reads private snapshots and
 * changes nothing. The chain is not consulted, so a payment sent for an expired
 * quote is not detected here; its row stays in place for the successor. */
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { exact, insist, object } from "../../packages/community/common.ts";
import { listSqliteFiles } from "./web2-host-inspect.ts";
import { profileDigest } from "./profile-canonical.ts";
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
const SAFE_LIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface LiveStateCheckOptions {
  /** Only on a site proven down: waiting paid orders and open quotes stay intact
   * for the repaired release to use, and must not be given up. */
  allowWaitingOrders?: boolean;
  /** Only on a site proven down: give up this exact blocking broadcast id
   * (active capture or unsettled replay) without editing the database. */
  abandonLiveId?: string;
}

export type LivePaymentState = "none" | "releasable" | "spent" | "unknown";
export type Web2GiveUpLiveCode =
  | "web2_live_paid_capture_active"
  | "web2_live_paid_replay_unsettled"
  | "web2_live_capture_active";

export interface LiveWorkDetail {
  id: string | null;
  paid: boolean;
  state: "preparing" | "live" | "ended" | null;
  replayUntil: string | null;
  storageFundingUntil: null;
  paymentState: LivePaymentState;
  activeUpload?: boolean;
}

export interface Web2GiveUpLiveTransition {
  schema: "pirate.web2-live-give-up/1";
  id: string;
  code: Web2GiveUpLiveCode;
  paid: boolean;
  state: "preparing" | "live" | "ended";
  replayUntil: string | null;
  storageFundingUntil: null;
  paymentState: LivePaymentState;
  activeUpload?: boolean;
  consequences: string[];
  consequenceSha256: string;
  approvalNonce: string;
}

const GIVE_UP_SCHEMA = "pirate.web2-live-give-up/1";
const GIVE_UP_CODES = new Set<string>([
  "web2_live_paid_capture_active",
  "web2_live_paid_replay_unsettled",
  "web2_live_capture_active",
]);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HEX64 = /^[0-9a-f]{64}$/;
const PAYMENT_STATES = new Set<string>(["none", "releasable", "spent", "unknown"]);
const KNOWN_STATES = new Set<string>(["preparing", "live", "ended"]);

export function giveUpLiveConsequenceDigest(value: {
  id: string;
  code: Web2GiveUpLiveCode;
  paid: boolean;
  state: "preparing" | "live" | "ended";
  replayUntil: string | null;
  storageFundingUntil: null;
  paymentState: LivePaymentState;
  activeUpload?: boolean;
  consequences: string[];
}): string {
  return profileDigest({
    id: value.id,
    code: value.code,
    paid: value.paid,
    state: value.state,
    replayUntil: value.replayUntil,
    storageFundingUntil: value.storageFundingUntil,
    paymentState: value.paymentState,
    ...(value.activeUpload !== undefined ? { activeUpload: value.activeUpload } : {}),
    consequences: value.consequences,
  });
}

export function parseWeb2GiveUpLiveTransition(
  value: unknown,
  refusal = "web2_live_give_up_invalid",
): Web2GiveUpLiveTransition {
  const row = object(value);
  exact(row, [
    "schema", "id", "code", "paid", "state", "replayUntil", "storageFundingUntil",
    "paymentState", "consequences", "consequenceSha256", "approvalNonce",
    ...(Object.hasOwn(row, "activeUpload") ? ["activeUpload"] : []),
  ]);
  insist(row.schema === GIVE_UP_SCHEMA, refusal, 409);
  insist(typeof row.id === "string" && SAFE_LIVE_ID.test(row.id), refusal, 409);
  insist(typeof row.code === "string" && GIVE_UP_CODES.has(row.code), refusal, 409);
  insist(typeof row.paid === "boolean" && row.paid === (row.code !== "web2_live_capture_active"), refusal, 409);
  insist(typeof row.state === "string" && KNOWN_STATES.has(row.state), refusal, 409);
  insist(row.replayUntil === null || (typeof row.replayUntil === "string" && ISO_UTC.test(row.replayUntil)), refusal, 409);
  insist(row.storageFundingUntil === null, refusal, 409);
  insist(typeof row.paymentState === "string" && PAYMENT_STATES.has(row.paymentState), refusal, 409);
  insist(row.paid || row.paymentState === "none", refusal, 409);
  if (row.activeUpload !== undefined) insist(typeof row.activeUpload === "boolean", refusal, 409);
  insist(
    Array.isArray(row.consequences) && row.consequences.length > 0 && row.consequences.length <= 8 &&
      row.consequences.every((line) => typeof line === "string" && line.length > 0 && line.length <= 400 && !/[\p{Cc}\p{Cf}\ufffd]/u.test(line)) &&
      row.consequences.some((line) => (line as string).includes(row.id as string)),
    refusal,
    409,
  );
  insist(typeof row.consequenceSha256 === "string" && HEX64.test(row.consequenceSha256), refusal, 409);
  insist(typeof row.approvalNonce === "string" && HEX64.test(row.approvalNonce), refusal, 409);
  const parsed = row as unknown as Web2GiveUpLiveTransition;
  insist(parsed.consequenceSha256 === giveUpLiveConsequenceDigest(parsed), refusal, 409);
  return parsed;
}

export function matchesGiveUpLiveDetail(
  approved: Web2GiveUpLiveTransition,
  detail: LiveWorkDetail & { code: string },
): boolean {
  return approved.id === detail.id &&
    approved.code === detail.code &&
    approved.paid === detail.paid &&
    approved.state === detail.state &&
    approved.replayUntil === detail.replayUntil &&
    approved.storageFundingUntil === detail.storageFundingUntil &&
    approved.paymentState === detail.paymentState &&
    Boolean(approved.activeUpload) === Boolean(detail.activeUpload);
}

export interface LiveWorkInspection {
  code: string | null;
  until?: string;
  blocking?: LiveWorkDetail;
  abandoned?: LiveWorkDetail & { code: string };
  waitingOrders?: { paid: number; quote: boolean };
}

function safeLiveId(value: unknown): string | null {
  return typeof value === "string" && SAFE_LIVE_ID.test(value) ? value : null;
}

function validUntilMs(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000
    ? value : null;
}

function safeState(value: unknown): "preparing" | "live" | "ended" | null {
  return value === "preparing" || value === "live" || value === "ended" ? value : null;
}

function inspect(db: DatabaseSync, live: Web2PaidLive, feedOwner: string, now: number, abandonId?: string) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  if (!APPLICATION_TABLES.every(name => tables.has(name))) return undefined;
  const any = (sql: string, ...values: (string | number)[]) =>
    db.prepare(`SELECT EXISTS (${sql}) AS found`).get(...values)!.found === 1;
  const refuse = (refusal: string, blocking?: LiveWorkDetail, until?: string) =>
    ({ refusal, blocking, until, abandoned: undefined as (LiveWorkDetail & { code: string }) | undefined, purchases: [] as PaidOrder[], quoteOpen: false, quoteUntilMs: null as number | null });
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
  let abandoned: (LiveWorkDetail & { code: string }) | undefined;
  const activeRows = db.prepare(`SELECT b.broadcast_id AS id, b.admission_state AS state,
      CASE WHEN json_type(b.broadcast_json,'$.replayUntilMs') IN ('integer','real')
        THEN json_extract(b.broadcast_json,'$.replayUntilMs') END AS until,
      EXISTS (SELECT 1 FROM live_swarm_publication_events e
        WHERE e.community_id=b.community_id AND e.broadcast_id=b.broadcast_id
          AND e.kind='playlist' AND e.status='confirmed') AS confirmed_playlist
    FROM live_broadcasts b WHERE b.admission_state IN ('preparing','live')
    ORDER BY b.created_at_ms ASC, b.broadcast_id ASC`).all();
  const blockingActive: LiveWorkDetail[] = [];
  for (const row of activeRows) {
    const id = safeLiveId(row.id);
    const state = safeState(row.state);
    const untilMs = validUntilMs(row.until);
    const paymentState: LivePaymentState = state === "preparing"
      ? (row.confirmed_playlist === 1 ? "spent" : "releasable")
      : (state === "live" ? "spent" : "unknown");
    const detail: LiveWorkDetail = {
      id, paid: true, state, replayUntil: untilMs ? new Date(untilMs).toISOString() : null,
      storageFundingUntil: null, paymentState,
    };
    if (abandonId && id === abandonId && state !== null) {
      if (!abandoned) abandoned = { ...detail, code: "web2_live_paid_capture_active" };
    } else blockingActive.push(detail);
  }
  if (blockingActive.length) return refuse("web2_live_paid_capture_active", blockingActive[0]);
  // A final sequence closes intake and nothing resumes an unpublished broadcast,
  // so events left behind by either are inert.
  const uploadRows = db.prepare(`SELECT e.broadcast_id AS id,
      COALESCE(b.admission_state,'') AS state,
      CASE WHEN b.broadcast_json IS NOT NULL AND json_type(b.broadcast_json,'$.replayUntilMs') IN ('integer','real')
        THEN json_extract(b.broadcast_json,'$.replayUntilMs') END AS until
    FROM live_swarm_publication_events e
    LEFT JOIN live_swarm_publications p ON p.community_id=e.community_id AND p.broadcast_id=e.broadcast_id
    LEFT JOIN live_broadcasts b ON b.community_id=e.community_id AND b.broadcast_id=e.broadcast_id
    WHERE e.status IN ('pending','uploading') AND p.final_sequence IS NULL
      AND COALESCE(b.admission_state,'')<>'unpublished'
    GROUP BY e.community_id, e.broadcast_id
    ORDER BY e.broadcast_id ASC`).all();
  const blockingUploads: { detail: LiveWorkDetail; untilMs: number | null }[] = [];
  for (const row of uploadRows) {
    const id = safeLiveId(row.id);
    const state = safeState(row.state);
    const untilMs = validUntilMs(row.until);
    // An event left behind on an ended broadcast stops blocking once its replay expires.
    if (state === "ended" && untilMs !== null && untilMs <= now) continue;
    const paymentState: LivePaymentState = state === "ended" || state === "live" ? "spent" : "unknown";
    const detail: LiveWorkDetail = {
      id, paid: true, state, replayUntil: untilMs ? new Date(untilMs).toISOString() : null,
      storageFundingUntil: null, paymentState, activeUpload: true,
    };
    // Refuse the Live exception if no matching live_broadcasts row establishes the broadcast state.
    if (abandonId && id === abandonId && state !== null) {
      if (!abandoned) abandoned = { ...detail, code: UNSETTLED };
    } else blockingUploads.push({ detail, untilMs });
  }
  if (blockingUploads.length) {
    const invalid = blockingUploads.find(r => r.untilMs === null);
    if (invalid) return refuse(UNSETTLED, invalid.detail);
    const latest = blockingUploads.reduce((best, next) => (next.untilMs! > best.untilMs! ? next : best));
    const iso = new Date(latest.untilMs!).toISOString();
    return refuse(`${UNSETTLED}: replay pending until ${iso} (replayUntilMs ${latest.untilMs})`, latest.detail, iso);
  }
  // Older releases leave expired replays pending. A stopped service cannot
  // run recovery between upgrade checks. Leave the database unchanged here.
  // A replay that nothing has begun to close waits for no running work: all of it is stored, and the
  // new release closes it. This check comes with that release. One that could not be closed by the
  // installed release must not keep out its own repair. A saved close or a feed write whose outcome
  // is unknown still belongs to the running release. Only what recovery really goes on with may pass.
  const validUntil = `COALESCE(json_type(broadcast_json,'$.replayUntilMs')='integer'
    AND json_extract(broadcast_json,'$.replayUntilMs') BETWEEN 1 AND 8640000000000000,0)`;
  const replayRows = db.prepare(`SELECT b.broadcast_id AS id, b.admission_state AS state,
      CASE WHEN admission_state='ended'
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
            AND e.feed_index IS NOT NULL AND e.status<>'confirmed'))
    ORDER BY b.broadcast_id ASC`).all();
  const blockingReplays: { detail: LiveWorkDetail; untilMs: number | null }[] = [];
  for (const row of replayRows) {
    const id = safeLiveId(row.id);
    const state = safeState(row.state);
    const untilMs = validUntilMs(row.until);
    // Never repeat a stored value that is not a valid time.
    if (untilMs !== null && untilMs <= now) continue;
    const paymentState: LivePaymentState = state === "ended" ? "spent" : "unknown";
    const detail: LiveWorkDetail = {
      id, paid: true, state, replayUntil: untilMs ? new Date(untilMs).toISOString() : null,
      storageFundingUntil: null, paymentState,
    };
    if (abandonId && id === abandonId && state !== null) {
      if (!abandoned) abandoned = { ...detail, code: UNSETTLED };
    } else blockingReplays.push({ detail, untilMs });
  }
  if (blockingReplays.length) {
    const invalid = blockingReplays.find(r => r.untilMs === null);
    if (invalid) return refuse(UNSETTLED, invalid.detail);
    const latest = blockingReplays.reduce((best, next) => (next.untilMs! > best.untilMs! ? next : best));
    const iso = new Date(latest.untilMs!).toISOString();
    return refuse(`${UNSETTLED}: replay pending until ${iso} (replayUntilMs ${latest.untilMs})`, latest.detail, iso);
  }
  const unused = `FROM live_paid_orders o WHERE lower(o.owner)=? AND lower(o.host_wallet)=?
    AND NOT EXISTS (SELECT 1 FROM live_broadcasts b WHERE b.community_id=o.community_id AND b.setup_id=o.setup_id AND b.admission_state<>'unpublished')`;
  const purchases = db.prepare(`SELECT o.community_id AS communityId, o.setup_id AS setupId, o.nonce AS "order", o.tx
    ${unused} AND o.tx IS NOT NULL`).all(...identity).map(row => ({ ...row }) as unknown as PaidOrder);
  const quoteRow = db.prepare(`SELECT MAX(o.expires_ms) AS until ${unused} AND o.tx IS NULL AND o.expires_ms>?`).get(...identity, now) as { until?: unknown } | undefined;
  const quoteUntilMs = validUntilMs(quoteRow?.until);
  return { refusal: undefined, blocking: undefined, until: undefined, abandoned, purchases,
    quoteOpen: quoteRow?.until !== null && quoteRow?.until !== undefined, quoteUntilMs };
}

export async function inspectPaidLiveState(
  policy: Pick<Web2RuntimeBindingPolicy, "live" | "graph" | "target">, now: number, options?: LiveStateCheckOptions,
): Promise<LiveWorkInspection> {
  const { live } = policy;
  if (!selectsPaidLive(live)) return { code: null };
  const key = await readPrivateSecretText(live.feedKeyFile, 4096);
  let feedOwner: string;
  try {
    feedOwner = privateKeyToAccount(("0x" + key.replace(/^0x/, "")) as Hex).address.slice(2).toLowerCase();
  } catch {
    throw new Error("web2_live_feed_key_invalid");
  }
  const abandonId = options?.abandonLiveId ? safeLiveId(options.abandonLiveId) ?? undefined : undefined;
  const { database, objects } = policy.graph.stateRoots;
  let state: NonNullable<ReturnType<typeof inspect>>;
  try {
    assert(Number.isSafeInteger(now) && now > 0 && database, UNAVAILABLE);
    const found = [];
    for (const path of await listSqliteFiles(database, "paid_live", "database")) {
      const result = await paidLiveSnapshot(path, "database", policy.target.maintenanceDirectory,
        db => inspect(db, live, feedOwner, now, abandonId));
      if (result) found.push(result);
    }
    assert(found.length === 1, UNAVAILABLE);
    state = found[0]!;
  } catch (error) {
    // Database errors can quote stored values. Never repeat them.
    throw new Error(UNAVAILABLE, { cause: unreadableReason(error) });
  }
  if (state.refusal) {
    return {
      code: state.refusal,
      ...(state.until ? { until: state.until } : {}),
      ...(state.blocking ? { blocking: state.blocking } : {}),
    };
  }
  const outstanding = Boolean(state.purchases.length &&
    !(objects && await allPaidOrdersReleased(objects, policy.graph.durableScope, state.purchases, now, policy.target.maintenanceDirectory)));
  if (!options?.allowWaitingOrders) {
    if (outstanding) return { code: "web2_live_paid_purchase_outstanding" };
    if (state.quoteOpen) return { code: "web2_live_paid_quote_open", ...(state.quoteUntilMs ? { until: new Date(state.quoteUntilMs).toISOString() } : {}) };
    return { code: null, ...(state.abandoned ? { abandoned: state.abandoned } : {}) };
  }
  const waitingOrders = (outstanding || state.quoteOpen)
    ? { paid: outstanding ? state.purchases.length : 0, quote: state.quoteOpen }
    : undefined;
  return {
    code: null,
    ...(state.abandoned ? { abandoned: state.abandoned } : {}),
    ...(waitingOrders ? { waitingOrders } : {}),
  };
}

export async function requireSettledPaidLive(
  policy: Pick<Web2RuntimeBindingPolicy, "live" | "graph" | "target">, now: number, options?: LiveStateCheckOptions,
): Promise<void> {
  const result = await inspectPaidLiveState(policy, now, options);
  if (result.code) throw new Error(result.code);
}

/** Refuse to stop a site while a free live is prepared or on air. Its broadcast
 * ends for good after 40 seconds without the site, and an upgrade takes longer.
 * Asked last before the stop and at once after it, while going back still saves
 * the live. The running site ends an abandoned live by itself, but only if its
 * page sent heartbeats. Without them it counts while its media still arrives. */
export async function inspectFreeLiveState(
  policy: Pick<Web2RuntimeBindingPolicy, "live" | "graph" | "target">, now: number, options?: LiveStateCheckOptions,
): Promise<LiveWorkInspection> {
  const { live } = policy;
  if (!live?.enabled || selectsPaidLive(live)) return { code: null };
  const abandonId = options?.abandonLiveId ? safeLiveId(options.abandonLiveId) ?? undefined : undefined;
  const { database } = policy.graph.stateRoots;
  const found: { blocking?: LiveWorkDetail; abandoned?: LiveWorkDetail & { code: string } }[] = [];
  try {
    assert(database, FREE_UNAVAILABLE);
    for (const path of await listSqliteFiles(database, "live", "database")) {
      const inspected = await paidLiveSnapshot(path, "database", policy.target.maintenanceDirectory, db => {
        const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
        if (!APPLICATION_TABLES.every(name => tables.has(name))) return undefined;
        const rows = db.prepare(`SELECT b.broadcast_id AS id, b.admission_state AS state,
            CASE WHEN json_valid(b.broadcast_json) AND json_type(b.broadcast_json,'$.replayUntilMs') IN ('integer','real')
              THEN json_extract(b.broadcast_json,'$.replayUntilMs') END AS until
          FROM live_broadcasts b
          WHERE admission_state IN ('preparing','live')
            AND (CASE WHEN json_valid(broadcast_json) THEN json_type(broadcast_json,'$.hostCapture') END IS NOT NULL
              OR MAX(created_at_ms, COALESCE((SELECT MAX(received_at_ms) FROM live_swarm_publication_events e
                WHERE e.community_id=b.community_id AND e.broadcast_id=b.broadcast_id),0)) > ?)
          ORDER BY created_at_ms ASC, broadcast_id ASC`)
          .all(now - SILENT_MS);
        let abandoned: (LiveWorkDetail & { code: string }) | undefined;
        const blocking: LiveWorkDetail[] = [];
        for (const row of rows) {
          const id = safeLiveId(row.id);
          const untilMs = validUntilMs(row.until);
          const state = safeState(row.state);
          const detail: LiveWorkDetail = {
            id, paid: false, state,
            replayUntil: untilMs ? new Date(untilMs).toISOString() : null,
            storageFundingUntil: null, paymentState: "none",
          };
          if (abandonId && id === abandonId && state !== null) {
            if (!abandoned) abandoned = { ...detail, code: "web2_live_capture_active" };
          } else blocking.push(detail);
        }
        return { blocking: blocking[0], abandoned };
      });
      if (inspected !== undefined) found.push(inspected);
    }
    assert(found.length === 1, FREE_UNAVAILABLE);
  } catch (error) {
    // Database errors can quote stored values. Never repeat them.
    throw new Error(FREE_UNAVAILABLE, { cause: unreadableReason(error) });
  }
  if (found[0]!.blocking) return { code: "web2_live_capture_active", blocking: found[0]!.blocking };
  return { code: null, ...(found[0]!.abandoned ? { abandoned: found[0]!.abandoned } : {}) };
}

export async function requireNoFreeLive(
  policy: Pick<Web2RuntimeBindingPolicy, "live" | "graph" | "target">, now: number, options?: LiveStateCheckOptions,
): Promise<void> {
  const result = await inspectFreeLiveState(policy, now, options);
  if (result.code) throw new Error(result.code);
}
