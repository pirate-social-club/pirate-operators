import { CHAT_HEADER } from "../packages/community/live-chat.ts";
import { isBlocked } from "../packages/community/blocks.ts";
import { isHeldProfileMedia, isHeldProfileText } from "../packages/community-profile/store.ts";
import { appendChat, chatInput, chatOpen, chatWindow, closeLiveChat } from "./community-live-chat.ts";
import { liveSetupKey as key, setupForOrder, validSetup, type StoredLiveSetup } from "./community-live-setup.ts";
import { asPayer, livePayerApi, payerSession, payerWrite } from "./live-payer.ts";
import { heldAfterReturn, requireReleased, returnHold } from "./return-hold.ts";
import { LOST_LIVE, REVIEW_LIVE } from "./return-hold-file.ts";
import { heldAfter, openedPayments, recordPaymentStep, reportedStep, requireNoneOnItsWay, secondStorage, type PaymentStep } from "./live-payment-hold.ts";
import { LIVE_LINK_RECORD, paymentPointer, payerLiveReview, reserveLiveOrder, type LiveOrderQuote, publicLivePayment, reservedPaymentLink } from "./community-live-evidence.ts";
// Host start and private purchase binding adapted from the v26 live service.
import { minRemainingSeconds, OtherPurchase, replayHours as REPLAY_HOURS } from "./community-live-receipt.ts";
import { readPaidLiveBatch } from "./community-live-writer.ts";
import {
  checkedPurchase, type LiveOrderShortfall, type LiveStartAdmission, type PurchaseBinding,
} from "./community-live-start.ts";
import { readMediaDisk } from "../packages/community-media/room.ts";
import { publicReport } from "../packages/community/public-report.ts";
import { captureExpired, interruptionAt, segmentTiming, LIVE_GRACE_MS, LIVE_SILENCE_MS, type HostCapture } from "./community-live-health.ts";
import {
  accountSession,
  authenticatedWrite,
  hostSessionUntil,
  sessionOrigin,
  type AccountSession,
  type AuthContext,
} from "../packages/community/accounts.ts";
import { CommunityError, emptyBody as requireEmptyPost, exact, hashJson, insist, jsonBody, object, publicId, text } from "../packages/community/common.ts";
import {
  LIVE_BROADCAST_VERSION,
  LIVE_MIN_SESSION_MS,
  LIVE_ROOM,
  LIVE_START_ROOM,
  LIVE_VERSION,
  type LiveBroadcastView,
  type LiveSetupView,
  type PublicLiveBroadcastView,
} from "../packages/community/live.ts";
import type { OwnerVerification } from "../packages/community/owner-authorization-verifier.ts";
import {
  configuredSwarmLiveTransport,
  isPaidLiveWriter,
  paidLiveSelected,
  livePaidWriterMatches,
  publicPlaylistVersion,
  inspectLiveConfiguration,
  reportIncompleteLiveConfiguration,
  type LiveConfigEnvironment,
} from "./community-live-swarm.ts";
import { sharePlaylistRead } from "./community-live-playlist-share.ts";
import { localPublication, type LiveMediaTransport, type SharePiece } from "./community-live-transport.ts";

// Only the installed, supervised reader supplies this request-local handoff.
export const privateFileRelease = Symbol("privateFileRelease");
export interface PrivateFileRelease {
  refresh?: () => Promise<() => void>;
  share?: (database: object, waitUntil: (promise: Promise<unknown>) => void) => SharePiece;
}
interface LiveEnv extends LiveConfigEnvironment {
  [privateFileRelease]?: PrivateFileRelease;
  PUBLIC_REPORT_URL?: string;
  DB: D1Database;
  MEDIA: R2Bucket;
  /** The one wallet allowed to go live in this community: the musician's own
   * sign-up wallet, set by the operator at deployment. Unset disables Live. */
  LIVE_HOST_WALLET?: string;
  LIVE_SWARM_RECEIPT_DEBUG?: string;
  LIVE_WAIT_UNTIL?: (promise: Promise<unknown>) => void;
  COMMUNITY_PIN_SERVICE?: { fetch(request: Request): Promise<Response> };
}
/** A broadcast is first written to this server's disk. Nobody pays for one
 * without room for an hour, or while the host does not say how much there is, or
 * whether a writer on this server can take it. Ask only
 * after looking for a payment already made, which is always shown first. */
async function requireLiveRoom(env: LiveEnv, origin: string) {
  const disk = await readMediaDisk(env.COMMUNITY_PIN_SERVICE, origin);
  insist(disk && !disk.writerUnknown, "live_disk_unknown", 503);
  // A writer on this server has its own disk, and a live needs room on both.
  insist(disk.uploads >= LIVE_ROOM && !disk.writerFull, "live_disk_full", 503);
}
/** For the operator: the writer on this server has no room or does not say that it can take a Live, so nobody can pay for one. */
export async function requireLiveWriter(env: Pick<LiveEnv, "COMMUNITY_PIN_SERVICE">, origin: string) {
  const disk = await readMediaDisk(env.COMMUNITY_PIN_SERVICE, origin);
  insist(!disk?.writerUnknown, "live_storage_not_ready", 503);
  insist(!disk?.writerFull, "live_disk_full", 503);
}
/** A paid one needs less, and starts without an answer too. A refusal says how much is missing and how long it can wait. */
async function requireStartRoom(env: LiveEnv, origin: string, startByMs: number) {
  const disk = await readMediaDisk(env.COMMUNITY_PIN_SERVICE, origin);
  if (disk && disk.bytes < LIVE_START_ROOM)
    throw new CommunityError("live_disk_full", 503,
      { startByMs, missingBytes: LIVE_START_ROOM - disk.bytes + disk.below });
}
/** Nobody pays for a Live that cannot start: none starts after a return from a
 * copy until the owner releases them. Ask where the room is asked for. */
async function requireLiveOffer(env: LiveEnv, origin: string) {
  await requireReleased(env, "broadcasts");
  await requireLiveRoom(env, origin);
}
interface LiveAuthorityRuntime {
  readonly ports: {
    readonly ownerAuthorization?: unknown;
    readonly ownerVerification?: OwnerVerification;
    readonly liveTransport?: LiveMediaTransport;
    /** Explicit in-process test fixture opt-in for disk-backed Live storage.
     * Never wired from deployment configuration or environment variables. */
    readonly allowLocalDiskFixture?: boolean;
  };
}
type LiveAuthority = () => Promise<LiveAuthorityRuntime>;

type StoredLiveBroadcast = LiveBroadcastView & {
  paidAdmission?: PurchaseBinding;
  authorId?: string;
  hostCapture?: HostCapture;
  recovery?: unknown;
  replayMediaCleanedAtMs?: number;
  hiddenAtMs?: number;
  replayCleanupAttempts?: number;
  replayLostAtMs?: number;
};

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** The only names a broadcast's playlists and media have, including a resumed camera's init. */
const PUBLIC_FILE_NAME = /^(?:(?:live|master)\.m3u8|init(?:-r[1-9]\d{0,8})?\.m4s|segment-[1-9]\d{0,8}\.m4s)$/;

function requestKey(communityId: string, accountId: string, requestId: string) {
  return `live/${communityId}/setup-request/${accountId}/${requestId}.json`;
}
function broadcastKey(communityId: string, id: string) {
  return `live/${communityId}/broadcast/${id}/broadcast.json`;
}
function broadcastFileKey(communityId: string, id: string, path: string) {
  return `live/${communityId}/broadcast/${id}/media/${path}`;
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

// This private index holds only a setup pointer. Always reconstruct the
// binding from the community setup and reservation before sharing status.
function invitationHandle(setup: StoredLiveSetup, host: string, owner: string) {
  return hashJson(["pirate.live-reservation/1", setup.communityId, setup.accountId, setup.id, host, owner]).slice(2);
}
function invitationKey(communityId: string, handle: string) {
  return `live/${communityId}/reservation/${hashJson(handle).slice(2)}.json`;
}
/** The host's latest invitation, so that any of their devices can go on with it. */
function latestInvitationKey(communityId: string, accountId: string) {
  return `live/${communityId}/invited/${hashJson(accountId).slice(2)}.json`;
}
type ReservedLink = NonNullable<Awaited<ReturnType<typeof reservedPaymentLink>>>;

// Both issuers and host recovery can disclose the URL. Record only a verified
// pointer, before any of them replies. An interrupted first put leaves no
// obligation on its own. After the put, recovery can finish the same record.
async function verifyPaymentLink(env: LiveEnv, issued: ReservedLink, action: "issue" | "recover") {
  const { communityId, setupId, order } = issued.link;
  const record = LIVE_LINK_RECORD + order, pointer = paymentPointer(communityId, issued.handle);
  try {
    const db = env.DB.withSession("first-primary");
    const read = () => db.prepare("SELECT value FROM karaoke_state WHERE key=?").bind(record).first<string>("value");
    const prior = await read();
    insist(prior === null || prior === pointer, "live_payment_unavailable", 503);
    if (action === "issue") {
      await env.MEDIA.put(pointer, JSON.stringify({ setupId }), {
        onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" },
      });
    }
    // A concurrent request may have created the pointer. Refuse a conflict.
    const saved = await readJson<{setupId?: unknown}>(env.MEDIA, pointer);
    if (action === "recover" && saved?.setupId !== setupId) return false;
    insist(saved?.setupId === setupId, "live_payment_unavailable", 503);
    if (prior === null) {
      await db.prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,?)").bind(record, pointer).run();
      insist(await read() === pointer, "live_payment_unavailable", 503);
    }
    return true;
  } catch {
    throw new CommunityError("live_payment_unavailable", 503);
  }
}
// The request and setup are private. A release only opens new work on
// this return, even if the writer, host and clock are unchanged.
async function currentPaidSetup(env: LiveEnv, setup: StoredLiveSetup) {
  return setup.returnId === (await returnHold(env))?.returnId;
}

async function requireCurrentSetup(env: LiveEnv, setup: StoredLiveSetup) {
  if (!await currentPaidSetup(env, setup)) {
    await requireReleased(env, "broadcasts");
    throw new CommunityError("live_invitation_replaced", 409);
  }
}

async function storedPaymentLink(
  env: LiveEnv, communityId: string, hostWallet: string, owner: string, handle: string,
) {
  const pointer = await readJson<{setupId?: unknown}>(env.MEDIA, paymentPointer(communityId, handle));
  const setupId = pointer?.setupId;
  if (typeof setupId !== "string" || !/^[a-f0-9-]{36}$/.test(setupId)) return null;
  const setup = validSetup(await readJson<StoredLiveSetup>(env.MEDIA, key(communityId, setupId)));
  if (!setup || setup.paidOwner !== owner || setup.id !== setupId || setup.communityId !== communityId) return null;
  const current = await reservedPaymentLink(env.DB, owner, {
    communityId, setupId, accountId: setup.accountId, hostWallet,
  });
  return current?.handle === handle ? { link: current.link, setup } : null;
}

async function invitedSetup(env: LiveEnv, communityId: string, hostWallet: string, owner: string, handle: string) {
  const pointer = await readJson<{setupId?: unknown}>(env.MEDIA, invitationKey(communityId, handle));
  const setupId = pointer?.setupId;
  if (typeof setupId !== "string" || !/^[a-f0-9-]{36}$/.test(setupId)) return null;
  const setup = validSetup(await readJson<StoredLiveSetup>(env.MEDIA, key(communityId, setupId)));
  return setup && setup.paidOwner === owner && setup.id === setupId && setup.communityId === communityId &&
    invitationHandle(setup, hostWallet, owner) === handle ? setup : null;
}

/** Only the host's latest invitation takes a new order. One made before the site
 * kept the latest has no such record, and still does. */
async function requireLatestInvitation(env: LiveEnv, setup: StoredLiveSetup) {
  await requireCurrentSetup(env, setup);
  const latest = await readJson<{setupId?: unknown}>(env.MEDIA, latestInvitationKey(setup.communityId, setup.accountId));
  insist(!latest || latest.setupId === setup.id, "live_invitation_replaced", 409);
}

/** Null once anyone has reserved with it: an invitation is good for one order. */
async function waitingInvitation(env: LiveEnv, communityId: string, accountId: string, hostWallet: string, owner: string) {
  const pointer = await readJson<{setupId?: unknown}>(env.MEDIA, latestInvitationKey(communityId, accountId));
  const setupId = pointer?.setupId;
  if (typeof setupId !== "string" || !/^[a-f0-9-]{36}$/.test(setupId)) return null;
  const setup = validSetup(await readJson<StoredLiveSetup>(env.MEDIA, key(communityId, setupId)));
  if (!setup || setup.id !== setupId || setup.communityId !== communityId || setup.accountId !== accountId ||
    setup.paidOwner !== owner || !await currentPaidSetup(env, setup)) return null;
  if (await env.DB.prepare("SELECT 1 FROM live_paid_orders WHERE community_id=? AND setup_id=? LIMIT 1")
    .bind(communityId, setupId).first()) return null;
  return { title: setup.title, reservationPath: "/api/live/setup/reserve/" + invitationHandle(setup, hostWallet, owner) };
}

// Settlement records the order before closing a preparing start. Neither
// a lost replay nor a missing timestamp alone distinguishes it from history.
// A confirmed dispatch can count as spent even before public admission.
const returnedStart = `CASE WHEN b.admission_state='ended' AND b.admitted_at_ms IS NULL THEN EXISTS (
  SELECT 1 FROM live_paid_orders paid JOIN karaoke_state k
    ON k.key IN ('${REVIEW_LIVE}'||paid.nonce,'${LOST_LIVE}'||paid.nonce)
  WHERE paid.community_id=b.community_id AND paid.setup_id=b.setup_id AND paid.tx IS NOT NULL
) ELSE 0 END`;

// Pre-payment installations can have broadcasts without the order ledger.
const ownerHidden = "json_extract(b.broadcast_json,'$.hiddenAtMs') IS NOT NULL";
async function liveHistory(db: D1Database) {
  const row = await db.prepare(`SELECT (SELECT count(*) FROM sqlite_master
      WHERE type='table' AND name IN ('live_paid_orders','karaoke_state')) AS tables_present
    FROM sqlite_master WHERE type='table' AND name='live_broadcasts'`).first<{ tables_present: number }>();
  return row && { hidden: row.tables_present === 2 ? `(${returnedStart} OR ${ownerHidden})` : ownerHidden };
}

/** The live this wallet paid for, once viewers could see it. */
async function paidLive(db: D1Database, link: { communityId: string; setupId: string; order: string }, payer: string) {
  return db.prepare(`SELECT b.admission_state AS phase, o.tx, ${returnedStart} AS hidden FROM live_paid_orders o
    JOIN live_broadcasts b ON b.community_id=o.community_id AND b.setup_id=o.setup_id
    WHERE o.community_id=? AND o.setup_id=? AND o.nonce=? AND o.payer=? AND o.tx IS NOT NULL
      AND b.admission_state IN ('live','ended') LIMIT 1`)
    .bind(link.communityId, link.setupId, link.order, payer).first<{ phase: "live" | "ended"; tx: string; hidden: number }>();
}
async function orderStarted(db: D1Database, communityId: string, setupId: string) {
  const row = await broadcastAuthorityBySetup(db, communityId, setupId);
  return !!row && row.admissionState !== "unpublished";
}
// Free the setup and its purchase from a start that failed before viewers could
// see it. Keep the row and its journal under a retired setup ID. A worker still
// holding the old binding can no longer spend the storage.
async function retireFailedStart(db: D1Database, { admissionState, revision, broadcast }: BroadcastAuthority) {
  const capture = broadcast.hostCapture, now = Date.now();
  if (admissionState !== "unpublished" &&
      !(admissionState === "preparing" && capture && captureExpired(capture, now))) return false;
  const setupId = `${broadcast.setupId}:retired:${broadcast.id}`;
  const { paidAdmission: _paidAdmission, ...rest } = broadcast;
  const retired: StoredLiveBroadcast = { ...rest, setupId, state: "ended", endedAtMs: broadcast.endedAtMs ?? now, updatedAtMs: now };
  // A confirmed playlist can still be admitted by recovery, so leave that start alone.
  await db.prepare(
    `UPDATE live_broadcasts SET setup_id=?, broadcast_json=?, admission_state='unpublished', revision=revision+1, updated_at_ms=?
     WHERE community_id=? AND broadcast_id=? AND revision=? AND (admission_state='unpublished'
       OR (admission_state='preparing' AND NOT EXISTS (SELECT 1 FROM live_swarm_publication_events e
         WHERE e.community_id=live_broadcasts.community_id AND e.broadcast_id=live_broadcasts.broadcast_id
           AND e.kind='playlist' AND e.status='confirmed')))`,
  ).bind(setupId, JSON.stringify(retired), now, broadcast.communityId, broadcast.id, revision).run();
  return true;
}

// A paid order which can no longer carry a replay stops blocking the next one.
// Keep its ledger row and transaction, and record the reading that released it.
// Only this server writes these records, once, after a conclusive fresh reading.
const RELEASE_VERSION = "pirate.live-paid-release/1";
interface OrderRelease extends LiveOrderShortfall {
  schema: typeof RELEASE_VERSION;
  communityId: string;
  setupId: string;
  order: string;
  tx: string;
}
function releaseKey(communityId: string, order: string) {
  return `live/${communityId}/paid-release/${hashJson(order).slice(2)}.json`;
}
async function releasedOrder(bucket: R2Bucket, communityId: string, setupId: string, order: string, tx: string) {
  const saved = await readJson<OrderRelease>(bucket, releaseKey(communityId, order));
  return saved?.schema === RELEASE_VERSION && saved.communityId === communityId &&
    saved.setupId === setupId && saved.order === order && saved.tx === tx;
}
async function releaseOrder(
  env: LiveEnv, link: { communityId: string; setupId: string; order: string }, tx: string, short: LiveOrderShortfall,
) {
  const { communityId, setupId, order } = link;
  if (await orderStarted(env.DB, communityId, setupId)) return false;
  const record: OrderRelease = { schema: RELEASE_VERSION, communityId, setupId, order, tx, ...short };
  await env.MEDIA.put(releaseKey(communityId, order), JSON.stringify(record), {
    onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" },
  });
  insist(await releasedOrder(env.MEDIA, communityId, setupId, order, tx), "live_payment_unavailable", 503);
  return true;
}
// A copied purchase is neither available nor released. Keep it out of host
// selection and second-storage promises, but never pass it as a release to
// the reservation insert. Only current orders can earn a new release.
async function paidOrderHolds(
  env: LiveEnv, communityId: string, accountId: string, hostWallet: string, owner: string,
  recheck?: LiveStartAdmission,
) {
  const { results } = await env.DB.prepare(`SELECT o.setup_id, o.nonce, o.tx FROM live_paid_orders o
    WHERE o.community_id=? AND o.account_id=? AND o.host_wallet=? AND o.owner=? AND o.tx IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM live_broadcasts b
        WHERE b.community_id=o.community_id AND b.setup_id=o.setup_id AND b.admission_state<>'unpublished')`)
    .bind(communityId, accountId, hostWallet, owner)
    .all<{ setup_id: string; nonce: string; tx: string }>();
  const released: string[] = [], copied: string[] = [], current = new Set<string>();
  const hold = results.length ? await returnHold(env) : null;
  for (const { setup_id: setupId, nonce: order, tx } of results) {
    if (await releasedOrder(env.MEDIA, communityId, setupId, order, tx)) {
      released.push(order);
      continue;
    }
    if (hold && (await readJson<StoredLiveSetup>(env.MEDIA, key(communityId, setupId)))?.returnId !== hold.returnId) {
      copied.push(order);
      continue;
    }
    current.add(order);
    if (!recheck?.confirm) continue;
    const result = await recheck.confirm({ communityId, setupId, accountId, hostWallet }, order, hostWallet, accountId)
      .catch(() => null);
    // An outage or an incomplete reading leaves the paid order in place.
    if (result && "tx" in result && result.tx === tx && result.short &&
      await releaseOrder(env, { communityId, setupId, order }, tx, result.short)) {
      current.delete(order);
      released.push(order);
    }
  }
  return { released, copied, current };
}

// A signed payment can be mined long after its price expires, with nobody left to
// press Verify. The contract takes it at any time, so ask it about every expired
// order before offering to pay again. No order ever leaves the list. They add up
// over the months, so one question covers them all, and only an order it cannot
// call unpaid is read in full: a few at a time, and once more after a pause.
const LATE_PAYMENTS_AT_ONCE = 3;
const LATE_PAYMENT_PAUSE_MS = 500;
async function latePayment(
  env: LiveEnv, communityId: string, accountId: string, hostWallet: string, owner: string, now: () => number,
  reader: LiveStartAdmission, onOther?: (order: string) => void,
) {
  const { results: expired } = await env.DB.prepare(`SELECT setup_id, nonce, payer FROM live_paid_orders
    WHERE community_id=? AND account_id=? AND host_wallet=? AND owner=? AND tx IS NULL AND expires_ms<=?
    ORDER BY expires_ms, setup_id`)
    .bind(communityId, accountId, hostWallet, owner, now())
    .all<{ setup_id: string; nonce: string; payer: string }>();
  const unpaid = expired.length
    ? await reader.unpaid?.(expired.map(({ nonce: order, payer }) => ({ order, payer }))) : undefined;
  const results = expired.filter(({ nonce }) => !unpaid?.has(nonce));
  // Whether it was paid, or null without an answer.
  const paid = async ({ setup_id: setupId, nonce: order }: typeof results[number]) => {
    try {
      const result = await reader.confirm?.({ communityId, setupId, accountId, hostWallet }, order, hostWallet, accountId);
      return result ? "tx" in result : null;
    } catch (error) {
      // Both providers agree that the payer bought something else under this
      // order's id. That order stays unpaid and must not stop the next one.
      if (error instanceof OtherPurchase) {
        onOther?.(order);
        return false;
      }
      return null;
    }
  };
  let found: { setupId: string; order: string } | null = null, unanswered = false;
  for (let at = 0; at < results.length; at += LATE_PAYMENTS_AT_ONCE) {
    const group = results.slice(at, at + LATE_PAYMENTS_AT_ONCE);
    const answers = await Promise.all(group.map(paid));
    if (answers.includes(null)) {
      await new Promise(resolve => setTimeout(resolve, LATE_PAYMENT_PAUSE_MS));
      await Promise.all(group.map(async (row, i) => { answers[i] ??= await paid(row); }));
    }
    const row = group[answers.indexOf(true)];
    if (row) found ??= { setupId: row.setup_id, order: row.nonce };
    // One order without an answer must not hide the payment of a later one, but
    // when a whole group has none, the providers are away.
    unanswered ||= answers.includes(null);
    if (answers.every(answer => answer === null)) break;
  }
  // An outage proves nothing. Never answer it with an offer to pay. A payment
  // that was found leads to its own broadcast, whatever the others would say.
  insist(found || !unanswered, "live_payment_unavailable", 503);
  return found;
}

/** Time budget for reading a second paid storage's date beside the first.
 * Never lets an optional second-storage lookup hold up confirming the first. */
const OTHER_PAID_BUDGET_MS = 4_000;

/** The second paid storage beside this one, if both were charged after all. */
async function otherPaid(
  env: LiveEnv, link: { communityId: string; accountId: string; hostWallet: string; owner: string; order: string },
  forHost: boolean, now: () => number, reader: LiveStartAdmission, knownFundedUntilMs?: number,
) {
  const { communityId, accountId, hostWallet, owner, order } = link;
  const scope = [env, communityId, accountId, hostWallet, owner] as const;
  // A late payment is recorded when it is read. Ask only if a wallet was opened.
  if ((await openedPayments(env, link, now())).any) await latePayment(...scope, now, reader).catch(() => null);
  let holds = await paidOrderHolds(...scope);
  if (holds.current.size < 2) return undefined;
  const funded = new Map<string, number>();
  if (knownFundedUntilMs !== undefined) funded.set(order, knownFundedUntilMs);
  if (reader.confirm) {
    holds = await paidOrderHolds(...scope, {
      ...reader,
      confirm: async (binding, candidate, actor, account) => {
        if (candidate === order) return null;
        const confirmed = await reader.confirm!(binding, candidate, actor, account);
        if (confirmed && "fundedUntilMs" in confirmed && confirmed.fundedUntilMs !== undefined)
          funded.set(candidate, confirmed.fundedUntilMs);
        return confirmed;
      },
    });
  }
  return secondStorage(env, link, order, holds.current, forHost, now(), async (setupId, candidate) => {
    const cached = funded.get(candidate);
    if (cached !== undefined) return cached;
    const purchase = await reader.read({ communityId, setupId, accountId, hostWallet }).catch(() => null);
    return purchase ? purchase.fundedUntilMs : null;
  });
}

async function boundedOtherPaid(
  env: LiveEnv, link: { communityId: string; accountId: string; hostWallet: string; owner: string; order: string },
  forHost: boolean, now: () => number, reader: LiveStartAdmission, knownFundedUntilMs?: number,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = otherPaid(env, link, forHost, now, reader, knownFundedUntilMs).catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), OTHER_PAID_BUDGET_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// The authenticated binding is the only selector. A pinned purchase survives
// quote expiry, but a released order or a setup already used for a broadcast
// cannot be selected. A start whose page went away before viewers saw it is not
// a use, even before recovery has ended it.
async function currentReservedSetup(
  env: LiveEnv, communityId: string, accountId: string, hostWallet: string, owner: string, now: () => number,
  reader?: LiveStartAdmission, onOther?: (order: string) => void,
): Promise<{ setupId: string; order: string; unpurchased: boolean } | null> {
  if (reader) {
    // Record late payments first, so the oldest order leads even if the host has
    // paid for another one since. An outage cannot hide an order already known.
    let outage: unknown;
    const late = await latePayment(env, communityId, accountId, hostWallet, owner, now, reader, onOther)
      .catch(error => { outage = error; return null; });
    const known = await currentReservedSetup(env, communityId, accountId, hostWallet, owner, now);
    if (outage && !known) throw outage;
    // A mined payment that is not final yet comes before an order still unpaid.
    if (!late || (known && !known.unpurchased)) return known;
    const hold = await returnHold(env);
    if (hold && (await readJson<StoredLiveSetup>(env.MEDIA, key(communityId, late.setupId)))?.returnId !== hold.returnId) return null;
    return { ...late, unpurchased: false };
  }
  const { released, copied } = await paidOrderHolds(env, communityId, accountId, hostWallet, owner);
  const excluded = JSON.stringify([...released, ...copied]);
  // Finality can arrive after a reservation has expired. Recover the oldest
  // paid order first, whenever it was mined, with the active unpaid one last.
  async function next() {
    return env.DB.prepare(`SELECT o.setup_id, o.nonce, o.tx FROM live_paid_orders o
      WHERE o.community_id=? AND o.account_id=? AND o.host_wallet=? AND o.owner=?
        AND (o.tx IS NOT NULL OR o.expires_ms>?)
        AND NOT (o.tx IS NOT NULL AND o.nonce IN (SELECT value FROM json_each(?)))
        AND NOT EXISTS (SELECT 1 FROM live_broadcasts b
          WHERE b.community_id=o.community_id AND b.setup_id=o.setup_id AND (b.admission_state IN ('live','ended')
            OR (b.admission_state='preparing' AND
              COALESCE(json_extract(b.broadcast_json,'$.hostCapture.lastAtMs'),0)+${LIVE_SILENCE_MS + LIVE_GRACE_MS}>?)))
      ORDER BY (o.tx IS NULL), o.expires_ms, o.setup_id
      LIMIT 1`).bind(communityId, accountId, hostWallet, owner, now(), excluded, Date.now())
      .first<{setup_id: string; nonce: string; tx: string | null}>();
  }
  const row = await next();
  if (!row || (row.tx === null && copied.length) || typeof row.setup_id !== "string" || !/^[a-f0-9-]{36}$/.test(row.setup_id)) return null;
  const setupId = row.setup_id;
  const setup = await readJson<StoredLiveSetup>(env.MEDIA, key(communityId, setupId));
  if (!setup || !setupForOrder(setup, { setupId, communityId, accountId, owner }) ||
    !await currentPaidSetup(env, setup)) return null;
  // Reuse the read-only quote and receipt checks without generating a share link.
  const status = await publicLivePayment(env.DB, {
    communityId, accountId, hostWallet, setupId, owner, order: row.nonce,
  }, now());
  if (!status || status.phase === "expired") return null;
  const current = await next();
  return current?.setup_id === setupId && current.nonce === row.nonce
    ? { setupId, order: row.nonce, unpurchased: current.tx === null } : null;
}

function setupView(stored: StoredLiveSetup, nowMs: number): LiveSetupView {
  // Built field by field: setups stored before 2026-12-03 also carry the old
  // payment fields, which hosts no longer see.
  const { schema, id, communityId, accountId, title, replayHours, createdAtMs } = stored;
  return { schema, id, communityId, accountId, title, replayHours, createdAtMs, updatedAtMs: nowMs };
}
function validBroadcast(value: StoredLiveBroadcast | null): StoredLiveBroadcast | null {
  if (
    !value ||
    value.schema !== LIVE_BROADCAST_VERSION ||
    typeof value.id !== "string" ||
    typeof value.setupId !== "string" ||
    typeof value.communityId !== "string" ||
    typeof value.accountId !== "string" ||
    typeof value.postId !== "string" ||
    !/^0x[0-9a-f]{64}$/.test(value.postId) ||
    typeof value.title !== "string" ||
    (value.state !== "live" && value.state !== "ended") ||
    typeof value.startedAtMs !== "number" ||
    typeof value.replayUntilMs !== "number"
  )
    return null;
  if (Object.hasOwn(value, "paidAdmission") && value.mediaTransport !== "swarm") return null;
  const slug = value.slug ?? liveSlug(value.title, value.postId);
  return { ...value, slug, postPath: livePostPath(slug), mediaTransport: value.mediaTransport ?? "local-service" };
}

type AdmissionState = "preparing" | "live" | "ended" | "unpublished";
interface BroadcastAuthority {
  readonly admissionState: AdmissionState;
  readonly revision: number;
  readonly broadcast: StoredLiveBroadcast;
}
function authorityFromRow(row: Record<string, unknown> | null | undefined): BroadcastAuthority | null {
  if (!row) return null;
  try {
    const broadcast = validBroadcast(JSON.parse(String(row.broadcast_json)) as StoredLiveBroadcast);
    const admissionState = String(row.admission_state) as AdmissionState;
    if (!broadcast || !["preparing", "live", "ended", "unpublished"].includes(admissionState)) return null;
    return { admissionState, revision: Number(row.revision), broadcast };
  } catch {
    return null;
  }
}
async function liveBroadcastTableExists(db: D1Database) {
  const row = await db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='live_broadcasts'`,
  ).first<Record<string, unknown>>();
  return !!row;
}
// R2 predates paid admission. Only a D1 winner may carry a purchase.
function legacyBroadcast(value: StoredLiveBroadcast | null) {
  return value && !Object.hasOwn(value, "paidAdmission") ? validBroadcast(value) : null;
}
async function legacyBroadcastById(bucket: R2Bucket, communityId: string, id: string) {
  return legacyBroadcast(await readJson<StoredLiveBroadcast>(bucket, broadcastKey(communityId, id)));
}
async function legacyBroadcastByPostId(bucket: R2Bucket, communityId: string, postId: string) {
  const pointer = await readJson<{ id?: unknown }>(bucket, `live/${communityId}/post/${postId}/broadcast.json`);
  if (!pointer || typeof pointer.id !== "string") return null;
  const stored = await legacyBroadcastById(bucket, communityId, pointer.id);
  return stored?.postId === postId ? stored : null;
}
async function legacyBroadcastBySlug(bucket: R2Bucket, communityId: string, slug: string) {
  const id = /-([0-9a-f]{64})$/.exec(slug)?.[1];
  if (id) {
    const stored = await legacyBroadcastByPostId(bucket, communityId, `0x${id}`);
    if (stored?.slug === slug) return stored;
  }
  const pointer = await readJson<{ id?: unknown }>(bucket, `live/${communityId}/post-slug/${slug}/broadcast.json`);
  if (!pointer || typeof pointer.id !== "string") return null;
  const stored = await legacyBroadcastById(bucket, communityId, pointer.id);
  return stored?.slug === slug ? stored : null;
}
async function adoptLegacyBroadcast(db: D1Database, broadcast: StoredLiveBroadcast | null) {
  const history = broadcast && await liveHistory(db);
  if (!history) return;
  const admissionState = broadcast.state === "live" ? "live" : "ended";
  await db.prepare(
    `INSERT OR IGNORE INTO live_broadcasts
     (community_id,broadcast_id,setup_id,account_id,author_id,post_id,slug,admission_state,broadcast_json,revision,admitted_at_ms,created_at_ms,updated_at_ms)
     VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?)`,
  ).bind(
    broadcast.communityId, broadcast.id, broadcast.setupId, broadcast.accountId, broadcast.authorId ?? null,
    broadcast.postId, broadcast.slug, admissionState, JSON.stringify(broadcast),
    broadcast.startedAtMs, broadcast.createdAtMs, broadcast.updatedAtMs,
  ).run();
  return history;
}
const broadcastIdOf = (folder: string) => folder.split("/").at(-2)!;
/** Broadcasts an earlier release left in storage alone. One that has its row,
 * in whatever state, was adopted or never had a file here, so none is opened. */
async function legacyLiveBroadcasts(bucket: R2Bucket, communityId: string, db: D1Database | null) {
  const rows: StoredLiveBroadcast[] = [];
  let cursor: string | undefined;
  do {
    const page: R2Objects = await bucket.list({ prefix: `live/${communityId}/broadcast/`, delimiter: "/", cursor });
    const known = new Set(db && page.delimitedPrefixes.length ? (await db.prepare(
      `SELECT broadcast_id FROM live_broadcasts WHERE community_id=? AND broadcast_id IN (SELECT value FROM json_each(?))`,
    ).bind(communityId, JSON.stringify(page.delimitedPrefixes.map(broadcastIdOf))).all<{ broadcast_id: string }>())
      .results.map((row) => row.broadcast_id) : []);
    for (const prefix of page.delimitedPrefixes) {
      if (known.has(broadcastIdOf(prefix))) continue;
      const stored = legacyBroadcast(await readJson<StoredLiveBroadcast>(bucket, prefix + "broadcast.json"));
      if (stored?.communityId === communityId) rows.push(stored);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return rows;
}
function boundAuthority(row: Record<string, unknown> | null) {
  const result = authorityFromRow(row);
  if (!row) return null;
  const broadcast = result?.broadcast;
  if (broadcast && !Object.hasOwn(broadcast, "paidAdmission")) return result;
  insist(broadcast && broadcast.id === row.broadcast_id && broadcast.accountId === row.account_id &&
    broadcast.communityId === row.community_id && broadcast.setupId === row.setup_id &&
    broadcast.postId === row.post_id &&
    (broadcast.state === "live") === (row.admission_state === "preparing" || row.admission_state === "live"),
    "live_purchase_required", 409);
  return result;
}
async function broadcastAuthority(db: D1Database, communityId: string, id: string) {
  if (!(await liveBroadcastTableExists(db))) return null;
  const row = await db.prepare(
    `SELECT community_id,broadcast_id,setup_id,account_id,post_id,admission_state,broadcast_json,revision
     FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`,
  ).bind(communityId, id).first<Record<string, unknown>>();
  return boundAuthority(row);
}
async function broadcastAuthorityBySetup(db: D1Database, communityId: string, setupId: string) {
  if (!(await liveBroadcastTableExists(db))) return null;
  const row = await db.prepare(
    `SELECT community_id,broadcast_id,setup_id,account_id,post_id,admission_state,broadcast_json,revision
     FROM live_broadcasts WHERE community_id=? AND setup_id=?`,
  ).bind(communityId, setupId).first<Record<string, unknown>>();
  return boundAuthority(row);
}
async function visibleBroadcastAuthority(
  db: D1Database, communityId: string, column: "post_id" | "slug", value: string, known?: { hidden: string },
) {
  const history = known ?? await liveHistory(db);
  if (!history) return null;
  const row = await db.prepare(
    `SELECT admission_state,broadcast_json,revision,${history.hidden} AS hidden FROM live_broadcasts b
     WHERE community_id=? AND ${column}=? AND admission_state IN ('live','ended')`,
  ).bind(communityId, value).first<Record<string, unknown>>();
  // An authoritative refusal must not fall through to a legacy object.
  if (row?.hidden) return { admissionState: null, broadcast: null, history };
  const authority = authorityFromRow(row);
  return authority && { ...authority, history };
}
function playlistHasFirstPlayableMedia(playlist: string) {
  const init = /^#EXT-X-MAP:URI="init\.m4s"/m.test(playlist);
  const firstSegment = playlist.split(/\r?\n/).some((line) => line.trim() === "segment-1.m4s");
  return init && firstSegment;
}
async function admitAuthority(env: LiveEnv, broadcast: StoredLiveBroadcast) {
  const db = env.DB;
  if (!(await liveBroadcastTableExists(db))) return false;
  // A hold leaves this start private. End can still retire it as unpublished.
  if (await heldAfterReturn(env, "broadcasts")) return false;
  const now = Date.now();
  const result = await db.prepare(
    `UPDATE live_broadcasts SET admission_state='live', admitted_at_ms=?, revision=revision+1, updated_at_ms=?
     WHERE community_id=? AND broadcast_id=? AND admission_state='preparing'`,
  ).bind(now, now, broadcast.communityId, broadcast.id).run();
  return result.meta.changes === 1;
}
async function admitIfPlayable(
  env: LiveEnv,
  configuredTransport: LiveMediaTransport | undefined,
  broadcast: StoredLiveBroadcast,
) {
  const { DB: db, MEDIA: bucket } = env;
  const authority = await broadcastAuthority(db, broadcast.communityId, broadcast.id);
  if (!authority || authority.admissionState !== "preparing") return false;
  let ready = false;
  if (broadcast.mediaTransport === "swarm") {
    ready = !!configuredTransport?.admissionReady && await configuredTransport.admissionReady(broadcast);
  } else {
    const object = await bucket.get(broadcastFileKey(broadcast.communityId, broadcast.id, "live.m3u8"));
    if (object) {
      const playlist = await object.text();
      const init = playlistHasFirstPlayableMedia(playlist)
        ? await bucket.head(broadcastFileKey(broadcast.communityId, broadcast.id, "init.m4s"))
        : null;
      const segment = init
        ? await bucket.head(broadcastFileKey(broadcast.communityId, broadcast.id, "segment-1.m4s"))
        : null;
      ready = !!init && !!segment;
    }
  }
  return ready ? await admitAuthority(env, broadcast) : false;
}
function validFileName(value: string | undefined): value is string {
  return !!value && FILE_NAME.test(value) && value !== "." && value !== ".." && !value.includes("%");
}
function liveSlug(title: string, postId: string) {
  const base = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16)
    .replace(/-+$/g, "") || "live";
  return `${base}-${postId.slice(2)}`;
}
function livePostPath(slug: string) {
  return `/posts/${slug}/`;
}
/** The designated host wallet, lowercased, or null when unset or invalid. */
export function liveHostWallet(env: { LIVE_HOST_WALLET?: string }) {
  const value = env.LIVE_HOST_WALLET?.trim().toLowerCase();
  return value && /^0x[0-9a-f]{40}$/.test(value) ? value : null;
}
/** True only when all five Live settings are present and valid and wallet is
 * the designated host. Partial or invalid configuration reports privately and
 * leaves Go live hidden. */
export function isLiveHost(env: LiveConfigEnvironment, wallet: string | undefined) {
  if (paidLiveSelected(env)) return false;
  const state = inspectLiveConfiguration(env);
  if (state.status === "incomplete") {
    reportIncompleteLiveConfiguration(env, state);
    return false;
  }
  return state.status === "configured" && !!wallet && wallet.toLowerCase() === state.hostWallet;
}
/** Only the designated host may start a live, and packaged installs require
 * all five Live settings plus a Swarm transport. Disk-backed fixtures opt in
 * explicitly in process. */
function requireLiveHost(
  env: LiveEnv,
  session: AccountSession,
  ports: LiveAuthorityRuntime["ports"],
) {
  insist(!paidLiveSelected(env) && !isPaidLiveWriter(ports.liveTransport), "live_unavailable", 403);
  if (ports.allowLocalDiskFixture === true) {
    const host = liveHostWallet(env);
    insist(host, "live_unavailable", 403);
    insist(session.wallet.toLowerCase() === host, "live_host_only", 403);
    return;
  }
  const state = inspectLiveConfiguration(env);
  if (state.status === "incomplete") {
    reportIncompleteLiveConfiguration(env, state);
    insist(false, "live_unavailable", 403);
  }
  insist(state.status === "configured", "live_unavailable", 403);
  insist(session.wallet.toLowerCase() === state.hostWallet, "live_host_only", 403);
  insist(ports.liveTransport, "live_swarm_transport_unavailable", 503);
}
function requirePaidHost(env: LiveEnv, session: AccountSession, transport: LiveMediaTransport | undefined) {
  const hostWallet = liveHostWallet(env);
  insist(hostWallet && session.wallet.toLowerCase() === hostWallet, "live_host_only", 403);
  const paidOwner = env.LIVE_PAID_OWNER;
  insist(paidOwner && livePaidWriterMatches(transport, env, paidOwner), "live_purchase_required", 409);
  return { hostWallet, paidOwner };
}

async function requireLiveSessionTime(request: Request, db: D1Database, session: AccountSession, nowMs: number) {
  const until = await hostSessionUntil(request, db, session, nowMs, LIVE_MIN_SESSION_MS);
  insist(until - nowMs >= LIVE_MIN_SESSION_MS, "live_session_expiring", 401);
}

function requireSetupHost(
  env: LiveEnv, session: AccountSession, ports: LiveAuthorityRuntime["ports"], reader?: LiveStartAdmission,
) {
  if (!paidLiveSelected(env) && reader === undefined) return requireLiveHost(env, session, ports);
  insist(reader && typeof reader.read === "function" && reader.owner === env.LIVE_PAID_OWNER,
    "live_paid_reader_unavailable", 503);
  requirePaidHost(env, session, ports.liveTransport);
}

async function resolveLivePorts(
  env: LiveEnv,
  authority: LiveAuthority,
): Promise<LiveAuthorityRuntime["ports"]> {
  try {
    return (await authority()).ports;
  } catch (error) {
    if (
      error instanceof CommunityError &&
      (error.code === "owner_runtime_unconfigured" ||
        error.code === "release_runtime_unconfigured" ||
        error.code === "historical_registered_release_profile_required")
    ) {
      return { liveTransport: configuredSwarmLiveTransport(env) ?? undefined };
    }
    throw error;
  }
}
function contentType(path: string) {
  if (path.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (path.endsWith(".m4s") || path.endsWith(".mp4")) return "video/mp4";
  return "application/octet-stream";
}
function broadcastTransport(
  broadcast: StoredLiveBroadcast,
  configured: LiveMediaTransport | undefined,
) {
  if (broadcast.mediaTransport !== "swarm") return null;
  insist(configured, "live_swarm_transport_unavailable", 503);
  return configured;
}
function hostView(row: StoredLiveBroadcast) {
  const {
    hostCapture,
    recovery: _recovery,
    paidAdmission: _paidAdmission,
    replayMediaCleanedAtMs: _cleanedAt,
    replayCleanupAttempts: _cleanupAttempts,
    replayLostAtMs: _lostAt,
    ...view
  } = row;
  return {
    ...view,
    ...(hostCapture && row.state === "live" ? { interrupted: Date.now() > interruptionAt(hostCapture) ||
      hostCapture.failedAtMs !== undefined } : {}),
  };
}
function publicBroadcast(row: StoredLiveBroadcast, reportUrl?: string, nowMs = Date.now()): PublicLiveBroadcastView {
  const { schema, communityId, postId, slug, postPath, title, state, startedAtMs, endedAtMs, replayUntilMs, playlistPath } = row;
  return { schema, communityId, postId, slug, postPath, title, state, startedAtMs, endedAtMs, replayUntilMs,
    replayRemainingMs: publicExpiryReply(row, nowMs) ? 0 : Math.max(0, replayUntilMs - nowMs),
    playlistPath,
    ...publicReport(reportUrl), ...(row.authorId ? { authorId: row.authorId } : {}),
    interrupted: hostView(row).interrupted, endReason: row.endReason, replayPending: row.replayPending,
    // An interrupted live has no sound for another reason.
    ...(state === "live" && row.hostCapture?.micOff && !hostView(row).interrupted ? { micOff: true as const } : {}),
    ...(state === "live" && row.chatPaused ? { chatPaused: true as const } : {}) };
}
export function publicExpiryReply(broadcast: Pick<StoredLiveBroadcast, "state" | "replayUntilMs" | "replayLostAtMs">, nowMs: number) {
  return broadcast.state === "ended" && (broadcast.replayLostAtMs !== undefined || nowMs >= broadcast.replayUntilMs);
}

/** Why nobody may read this file of a visible broadcast now, if so. */
function publicFileRefusal(broadcast: StoredLiveBroadcast, path: string, nowMs: number) {
  if (!PUBLIC_FILE_NAME.test(path)) return new CommunityError("invalid_request", 400);
  if (publicExpiryReply(broadcast, nowMs)) return new CommunityError("live_replay_expired", 410);
  if (broadcast.replayPending) return new CommunityError("live_replay_pending", 503);
  return null;
}
function publicFileHeaders(path: string) {
  return new Headers({
    "cache-control": "no-store",
    "content-type": contentType(path),
    "x-content-type-options": "nosniff",
  });
}
/** The directory check, then the transport's own limit for a playlist. */
const PLAYLIST_VIEWER_BUDGET_MS = 12_000;
/** Viewers who ask together share one directory check and one verified read. The
 * read exists only once its directory check has passed. Null leaves the request,
 * refusals included, to the usual path. */
async function sharedPublicPlaylist(
  request: Request, env: LiveEnv, communityId: string, postId: string, path: string,
  now: () => number, authority: LiveAuthority,
) {
  // Without this hook a first viewer who leaves would strand those waiting.
  const waitUntil = env.LIVE_WAIT_UNTIL;
  if (!waitUntil || !path.endsWith(".m3u8") || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const visible = async () => (await visibleBroadcastAuthority(env.DB, communityId, "post_id", postId))?.broadcast;
  const stored = await visible();
  if (!stored || stored.postId !== postId || stored.mediaTransport !== "swarm" ||
      publicFileRefusal(stored, path, now())) return null;
  const version = await publicPlaylistVersion(env, stored);
  if (!version) return null;
  const relative = request.headers.get("x-pirate-live-playlist") === "relative";
  const bytes = await sharePlaylistRead({
    database: env.DB, broadcast: `${communityId}/${stored.id}` + (relative ? "/relative" : ""), version, waitUntil,
    budgetMs: PLAYLIST_VIEWER_BUDGET_MS,
    async read(budgetMs) {
      insist(budgetMs > 0, "live_playlist_unavailable", 503);
      const deadline = Date.now() + budgetMs;
      const transport = broadcastTransport(stored, (await resolveLivePorts(env, authority)).liveTransport);
      const playlist = await transport?.readPlaylist(stored, deadline - Date.now(), relative);
      insist(playlist, "live_media_not_found", 404);
      return playlist;
    },
  });
  // The wait can outlast the broadcast's time in public.
  const current = await visible();
  insist(current && current.postId === postId, "live_broadcast_not_found", 404);
  const refusal = publicFileRefusal(current, path, now());
  if (refusal) throw refusal;
  return new Response(request.method === "HEAD" ? null : new Uint8Array(bytes), { headers: publicFileHeaders(path) });
}

export async function findLiveBroadcastBySlug(
  db: D1Database, bucket: R2Bucket, communityId: string, slug: string,
): Promise<StoredLiveBroadcast | null> {
  const { stored: row } = await storedBySlug(db, bucket, communityId, slug);
  return row && Object.hasOwn(row, "paidAdmission") ? hostView(row) : row;
}

async function storedBySlug(
  db: D1Database,
  bucket: R2Bucket,
  communityId: string,
  slug: string,
) {
  insist(/^[a-z0-9][a-z0-9-]{1,80}$/.test(slug), "invalid_request", 400);
  const authority = await visibleBroadcastAuthority(db, communityId, "slug", slug);
  const legacy = authority ? null : await legacyBroadcastBySlug(bucket, communityId, slug);
  if (legacy) await adoptLegacyBroadcast(db, legacy);
  return { stored: authority?.broadcast ?? legacy, admitted: authority?.admissionState === "live" };
}

/** List admitted broadcasts, carrying forward publicly admitted pre-authority R2 rows.
 * A post stays while its replay is prepared and after it ended, and says so. */
export async function liveFeedPosts(
  db: D1Database,
  bucket: R2Bucket,
  communityId: string,
  nowMs = Date.now(),
) {
  const rows: StoredLiveBroadcast[] = [];
  const represented = new Set<string>();
  const history = await liveHistory(db);
  if (history) {
    const result = await db.prepare(
      `SELECT admission_state,broadcast_json,revision FROM live_broadcasts b
       WHERE community_id=? AND (
         admission_state='live' OR (admission_state='ended' AND json_valid(broadcast_json) AND NOT (${history.hidden}))
       )
       ORDER BY created_at_ms DESC LIMIT 100`,
    ).bind(communityId).all<Record<string, unknown>>();
    for (const authority of result.results.map(authorityFromRow).filter((row): row is BroadcastAuthority => !!row)) {
      rows.push(authority.broadcast);
      represented.add(authority.broadcast.id);
      represented.add(authority.broadcast.postId);
    }
  }
  for (const legacy of await legacyLiveBroadcasts(bucket, communityId, history ? db : null)) {
    if (!represented.has(legacy.id) && !represented.has(legacy.postId)) {
      if (history && await db.prepare(`SELECT 1 FROM live_broadcasts b WHERE community_id=?
        AND (broadcast_id=? OR ((post_id=? OR slug=?) AND (${history.hidden}))) LIMIT 1`)
        .bind(communityId, legacy.id, legacy.postId, legacy.slug).first()) continue;
      await adoptLegacyBroadcast(db, legacy);
      rows.push(legacy);
    }
  }
  rows.sort((a, b) => b.startedAtMs - a.startedAtMs);
  const replay = (row: StoredLiveBroadcast) => publicExpiryReply(row, nowMs) ? "ended" as const
    : row.replayPending ? "preparing" as const : undefined;
  return rows.map((row) => ({
    schema: "pirate.community-live-post/1" as const,
    postId: row.postId,
    slug: row.slug,
    title: row.title,
    ...(row.authorId ? { authorId: row.authorId } : {}),
    state: row.state,
    postUrl: row.postPath,
    interrupted: hostView(row).interrupted,
    startedAtMs: row.startedAtMs,
    ...(row.endedAtMs ? { endedAtMs: row.endedAtMs } : {}),
    replayUntilMs: row.replayUntilMs,
    ...(replay(row) ? { replay: replay(row) } : {}),
  }));
}

/** Paid starts require an explicitly injected, independently verifying server reader.
 * Neither configuration nor an observation from a client grants admission. */
export async function communityLiveApi(
  request: Request,
  env: LiveEnv,
  context: AuthContext,
  reply: (body: unknown, status?: number) => Response,
  authority: LiveAuthority,
  now: () => number = Date.now,
  paidStart?: LiveStartAdmission,
  orderQuote?: LiveOrderQuote,
  freshController?: () => Promise<string>,
) {
  const url = new URL(request.url);
  const ownerLive = /^\/api\/operator\/live\/(0x[0-9a-f]{64})\/(hide|chat)$/.exec(url.pathname);
  if (ownerLive) {
    insist(request.method === "POST", "method_not_allowed", 405);
    insist(!url.search, "invalid_request", 400);
    const postId = ownerLive[1]!;
    const action = ownerLive[2] as "hide" | "chat";
    const session = await authenticatedWrite(request, env.DB, context);
    const body = await jsonBody(request, 1024);
    let paused: boolean | undefined;
    if (action === "hide") {
      exact(body, []);
    } else {
      exact(body, ["paused"]);
      insist(typeof body.paused === "boolean", "invalid_request", 400);
      paused = body.paused;
    }
    insist(freshController, "fresh_community_authority_required", 503);
    const controller = (await freshController()).toLowerCase();
    insist(session.wallet.toLowerCase() === controller, "live_operator_required", 403);
    const at = now();
    const liveSessionGuard = `EXISTS (SELECT 1 FROM community_sessions s
      JOIN credential_bindings b ON b.binding_id=s.binding_id AND b.account_id=s.account_id
      JOIN application_identity i ON i.id=1 AND i.community_id=s.community_id AND i.community_origin=?
      WHERE s.session_hash=? AND s.account_id=? AND s.binding_id=? AND s.csrf_token=?
        AND s.community_id=? AND s.community_origin=? AND s.expires_at>?
        AND b.namespace='moss' AND b.network=6343 AND b.subject=?)`;
    const sessionBinds = [
      context.origin, session.session_hash, session.account_id, session.binding_id,
      session.csrf_token, context.communityId, sessionOrigin(request, context), at, controller,
    ];
    if (action === "hide") {
      const result = await env.DB.prepare(
        `UPDATE live_broadcasts
         SET broadcast_json=json_set(broadcast_json,'$.hiddenAtMs',COALESCE(json_extract(broadcast_json,'$.hiddenAtMs'),?)),
             revision=revision+1, updated_at_ms=MAX(updated_at_ms,?)
         WHERE community_id=? AND post_id=? AND admission_state='ended' AND ${liveSessionGuard}`,
      ).bind(at, at, context.communityId, postId, ...sessionBinds).run();
      if (!result.meta.changes) {
        await authenticatedWrite(request, env.DB, context);
        const existing = await env.DB.prepare(
          "SELECT admission_state FROM live_broadcasts WHERE community_id=? AND post_id=? LIMIT 1",
        ).bind(context.communityId, postId).first<{ admission_state: string }>();
        insist(existing, "live_broadcast_not_found", 404);
        insist(existing.admission_state === "ended", "live_broadcast_still_live", 409);
        insist(false, "live_broadcast_not_found", 404);
      }
      return reply({ postId, hidden: true });
    }
    const updateExpr = paused
      ? "json_set(broadcast_json,'$.chatPaused',json('true'))"
      : "json_remove(broadcast_json,'$.chatPaused')";
    const result = await env.DB.prepare(
      `UPDATE live_broadcasts
       SET broadcast_json=${updateExpr}, revision=revision+1, updated_at_ms=MAX(updated_at_ms,?)
       WHERE community_id=? AND post_id=? AND admission_state='live' AND ${liveSessionGuard}`,
    ).bind(at, context.communityId, postId, ...sessionBinds).run();
    if (!result.meta.changes) {
      await authenticatedWrite(request, env.DB, context);
      const existing = await env.DB.prepare(
        "SELECT admission_state FROM live_broadcasts WHERE community_id=? AND post_id=? LIMIT 1",
      ).bind(context.communityId, postId).first<{ admission_state: string }>();
      insist(existing, "live_broadcast_not_found", 404);
      insist(existing.admission_state === "live", "live_broadcast_ended", 409);
      insist(false, "live_broadcast_not_found", 404);
    }
    return reply({ postId, chatPaused: paused });
  }
  const chat = /^\/api\/live-chat\/(0x[0-9a-f]{64})$/.exec(url.pathname);
  if (chat) {
    insist(request.method === "POST", "method_not_allowed", 405);
    insist(!url.search && liveHostWallet(env), "live_chat_closed", 404);
    const input = await chatInput(request);
    const session = await authenticatedWrite(request, env.DB, context);
    // Same public identity projection as the profile, plus the admission and
    // session at this send. Never use host capture or media payment credentials.
    const row = await env.DB.prepare(
      `SELECT l.admission_state,l.broadcast_json,l.revision,
        CASE WHEN p.display_name IS NOT NULL AND NOT ${isHeldProfileText("p.community_id", "p.account_id")} THEN p.display_name END AS display_name,
        CASE WHEN p.avatar_ref IS NOT NULL AND NOT ${isHeldProfileMedia("p.community_id", "p.avatar_ref")} THEN p.avatar_ref END AS avatar_ref
       FROM live_broadcasts l JOIN community_sessions s ON s.community_id=l.community_id
       LEFT JOIN community_profiles p ON p.community_id=l.community_id AND p.account_id=s.account_id
       WHERE l.community_id=? AND l.post_id=? AND l.admission_state='live'
         AND s.session_hash=? AND s.account_id=? AND NOT ${isBlocked("s.account_id")}`,
    ).bind(context.communityId, chat[1], session.session_hash, session.account_id).first<Record<string, unknown>>();
    const live = authorityFromRow(row)?.broadcast, at = now();
    insist(row && live && live.communityId === context.communityId && live.postId === chat[1] &&
      session.expires_at > at, "live_chat_closed", 404);
    const message = appendChat(env.DB, live, session, {
      displayName: typeof row.display_name === "string" ? row.display_name : null,
      avatarRef: typeof row.avatar_ref === "string" ? row.avatar_ref : null,
    }, input, at);
    return reply({ message, chat: chatWindow(request, env.DB, live) });
  }
  // All checkout routes use the same persisted order and server dependencies.
  // A client-provided selector cannot enable a read or reveal wallet calls.
  const checkout = typeof orderQuote === "function" && typeof paidStart?.confirm === "function" &&
    paidStart.owner === env.LIVE_PAID_OWNER &&
    !("LIVE_PAYMENT_STATUS" in env) && !("LIVE_SWARM_POSTAGE_BATCH_ID" in env);
  const payer = await livePayerApi(request, env.DB, context, reply, now, async ({ kind, handle }) => {
    const host = liveHostWallet(env), owner = env.LIVE_PAID_OWNER;
    insist(checkout && host && owner, "live_payment_unavailable", 503);
    if (kind === "live-invite") {
      const setup = await invitedSetup(env, context.communityId, host, owner, handle);
      if (!setup) return null;
      if (await currentPaidSetup(env, setup)) return setup.title;
      // While held, allow authentication to reach the hold response without
      // displaying a copied invitation. A payment link still opens its status.
      return url.pathname.endsWith("/challenge") && await heldAfterReturn(env, "broadcasts") ? "" : null;
    }
    return (await storedPaymentLink(env, context.communityId, host, owner, handle))?.setup.title ?? null;
  }, async (invitation, wallet) => {
    const hostWallet = liveHostWallet(env), owner = env.LIVE_PAID_OWNER, { communityId } = context;
    insist(checkout && hostWallet && owner, "live_payment_unavailable", 503);
    try {
      const setup = await invitedSetup(env, communityId, hostWallet, owner, invitation);
      if (setup) await requireCurrentSetup(env, setup);
      const issued = setup && await reservedPaymentLink(env.DB, owner,
        { communityId, setupId: setup.id, accountId: setup.accountId, hostWallet });
      // Anyone may hold the invitation. Only the wallet that reserved learns of its order.
      if (!issued || issued.payer !== wallet) return null;
      // Whatever became of the order: it may be paid without a page having recorded
      // it, over, or used. The payment's own page says which, and offers no second one.
      const { ports } = await authority();
      insist(livePaidWriterMatches(ports.liveTransport, env, owner), "live_payment_unavailable", 503);
      await verifyPaymentLink(env, issued, "issue");
      return issued.handle;
    } catch (error) {
      if (error instanceof CommunityError && error.status === 409) throw error;
      throw new CommunityError("live_payment_unavailable", 503);
    }
  });
  if (payer) return payer;
  if (url.pathname.startsWith("/api/live/payment-confirmation/")) {
    insist(request.method === "POST", "method_not_allowed", 405);
    insist(!url.search && !request.headers.has("x-live-capture"), "invalid_request", 400);
    const handle = /^\/api\/live\/payment-confirmation\/([0-9a-f]{64})$/.exec(url.pathname)?.[1];
    // A payer has no account, so this can never pass for the host's own check.
    const session = asPayer(request)
      ? { ...await payerWrite(request, env.DB, context, { kind: "live-payment", handle: handle ?? "" }, now()), account_id: "" }
      : await authenticatedWrite(request, env.DB, context);
    await requireEmptyPost(request);
    const host = liveHostWallet(env), owner = env.LIVE_PAID_OWNER;
    insist(handle, "live_payment_not_found", 404);
    insist(host && owner && paidStart?.owner === owner && paidStart.confirm && checkout,
      "live_payment_unavailable", 503);
    const payment = await storedPaymentLink(env, context.communityId, host, owner, handle);
    insist(payment, "live_payment_not_found", 404);
    const { link, setup } = payment;
    // The storage has done its work, and the payer has nothing left to learn from the
    // chain. The host's page still needs the check: a lost "Go live" is asked again.
    const used = asPayer(request) && await paidLive(env.DB, link, session.wallet.toLowerCase())
      .catch(() => { throw new CommunityError("live_payment_unavailable", 503); });
    if (used) {
      // No proof of admission and no fresh provider observation for a timed reply.
      insist(!used.hidden, "live_payment_unavailable", 503);
      const response = reply({ handle, chainId: 100, phase: used.phase, tx: used.tx });
      response.headers.set("cache-control", "private, no-store");
      return response;
    }
    const { ports } = await authority();
    const current = () => livePaidWriterMatches(ports.liveTransport, env, owner);
    insist(current(), "live_payment_unavailable", 503);
    let otherPurchase: OtherPurchase | undefined;
    const result = await paidStart.confirm(link, link.order, session.wallet.toLowerCase(), session.account_id)
      .catch((error: unknown) => {
        if (error instanceof OtherPurchase) {
          otherPurchase = error;
          return null;
        }
        throw new CommunityError("live_payment_unavailable", 503);
      });
    // Older pages check exact top-level key counts on this response, so only
    // include relative durations when the page opts in.
    const wantsDurations = request.headers.get("x-live-durations") === "1";
    if (otherPurchase) {
      insist(current(), "live_payment_unavailable", 503);
      const heldUntilMs = await heldAfter(env, link, now()).catch(() => undefined);
      const at = now();
      const response = reply({
        handle, chainId: 100, phase: "other_purchase",
        ...(otherPurchase.tx ? { tx: otherPurchase.tx } : {}),
        ...(heldUntilMs ? { heldUntilMs, ...(wantsDurations ? { heldForMs: Math.max(0, heldUntilMs - at) } : {}) } : {}),
      });
      response.headers.set("cache-control", "private, no-store");
      return response;
    }
    insist(result, "live_payment_not_found", 404);
    insist(current(), "live_payment_unavailable", 503);
    // A release is final. The next order may already be reserved, so a later
    // reading cannot restore this one, even if a lower price lengthens it.
    const copied = !await currentPaidSetup(env, setup);
    const released = "tx" in result && await (result.short && !copied
      ? releaseOrder(env, link, result.tx, result.short)
      : releasedOrder(env.MEDIA, link.communityId, link.setupId, link.order, result.tx))
      .catch(() => { throw new CommunityError("live_payment_unavailable", 503); });
    // A receipt can still be pinned. Eligibility of the batch alone does
    // not establish that the original site never used it.
    const phase = released ? "released" : copied && result.phase === "ready" ? "preparing" : result.phase;
    const second = phase === "ready"
      ? await boundedOtherPaid(env, link, !asPayer(request), now, paidStart,
          "fundedUntilMs" in result ? result.fundedUntilMs : undefined)
      : undefined;
    // Whoever has to start over learns here from when that works.
    const heldUntilMs = "tx" in result ? undefined : await heldAfter(env, link, now()).catch(() => undefined);
    // Any browser of this payer learns that the wallet was already asked.
    const reported = phase === "waiting" ? await reportedStep(env, link).catch(() => undefined) : undefined;
    const at = now();
    const body = "tx" in result
      ? {
          handle, chainId: 100, phase, tx: result.tx, validUntilMs: result.validUntilMs,
          ...(wantsDurations ? { validForMs: Math.max(0, result.validUntilMs - at) } : {}),
          ...(second ? { second } : {}),
        }
      : {
          handle, chainId: 100, phase,
          ...(heldUntilMs ? { heldUntilMs, ...(wantsDurations ? { heldForMs: Math.max(0, heldUntilMs - at) } : {}) } : {}),
          ...(reported ? { reported } : {}),
        };
    const response = reply(body);
    response.headers.set("cache-control", "private, no-store");
    return response;
  }
  // The payer's page says that it opens the wallet, and that it got a hash.
  const progress = /^\/api\/live\/payment-progress\/([a-f0-9]{64})\/(opened|sent)$/.exec(url.pathname);
  if (progress) {
    insist(request.method === "POST", "method_not_allowed", 405);
    insist(!url.search && !request.headers.has("x-live-capture"), "invalid_request", 400);
    const handle = progress[1]!;
    const session = await payerWrite(request, env.DB, context, { kind: "live-payment", handle }, now());
    await requireEmptyPost(request);
    const host = liveHostWallet(env), owner = env.LIVE_PAID_OWNER;
    insist(checkout && host && owner, "live_payment_unavailable", 503);
    const payment = await storedPaymentLink(env, context.communityId, host, owner, handle);
    insist(payment, "live_payment_not_found", 404);
    const { link, setup } = payment;
    await requireCurrentSetup(env, setup);
    await recordPaymentStep(env, link, session.wallet.toLowerCase(), progress[2] as PaymentStep, now);
    const response = reply({ recorded: true });
    response.headers.set("cache-control", "private, no-store");
    return response;
  }
  if (url.pathname.startsWith("/api/live/payment-review/")) {
    insist(request.method === "GET", "method_not_allowed", 405);
    insist(!url.search && request.body === null && !request.headers.has("x-live-capture"), "invalid_request", 400);
    const handle = /^\/api\/live\/payment-review\/([a-f0-9]{64})$/.exec(url.pathname)?.[1];
    const session = await payerSession(request, env.DB, context, { kind: "live-payment", handle: handle ?? "" }, now());
    const host = liveHostWallet(env), owner = env.LIVE_PAID_OWNER;
    const address = /^0x(?!0{40}$)[0-9a-f]{40}$/;
    insist(handle && checkout &&
      host && address.test(host) && owner && address.test(owner) && host !== owner, "live_payment_not_found", 404);
    const payment = await storedPaymentLink(env, context.communityId, host, owner, handle).catch(() => null);
    insist(payment, "live_payment_not_found", 404);
    const { link, setup } = payment;
    const current = async () => {
      const reservation = await currentReservedSetup(env, context.communityId, link.accountId, host, owner, now);
      return reservation?.setupId === link.setupId && reservation.order === link.order && reservation.unpurchased;
    };
    // Only a matching payer reaches this check. A late payment can supersede
    // the link before the provider reads or while they are in progress.
    const funding = await payerLiveReview(env.DB, link, session.wallet.toLowerCase(), now, async (binding, order) => {
      if (!await currentPaidSetup(env, setup)) {
        // A mined payment outranks the general hold. Never refresh the price
        // of a copied order, even when the payer has not seen a receipt.
        if (await heldAfterReturn(env, "broadcasts") && !await paidStart?.paymentSeen?.(order))
          throw new CommunityError("community_return_broadcasts_held", 409);
        return false;
      }
      if (!await current()) return false;
      const { ports } = await authority();
      const available = () => livePaidWriterMatches(ports.liveTransport, env, owner);
      insist(available(), "live_payment_unavailable", 503);
      const opened = await openedPayments(env, link, now());
      if (paidStart && await latePayment(env, context.communityId, link.accountId, host, owner, now, paidStart)) return false;
      requireNoneOnItsWay(opened);
      if (paidStart?.canOffer && !await paidStart.canOffer(binding, order)) return false;
      await requireLiveOffer(env, context.origin);
      if (!await current()) return false;
      insist(available(), "live_payment_unavailable", 503);
      return true;
    }).catch(error => {
      if (error instanceof OtherPurchase) throw new CommunityError("live_other_purchase", 409);
      // These describe public contract prices, the disk, smart-account checks and a hold after a return. Keep every other cause private.
      if (error instanceof CommunityError &&
          ["live_quote_settling", "live_quote_changed", "live_disk_full", "live_disk_unknown", "community_return_broadcasts_held",
            "live_payment_on_its_way", "live_payer_smart_account"].includes(error.code)) throw error;
      throw new CommunityError("live_payment_unavailable", 503);
    });
    insist(funding && now() < funding.expiresAtMs, "live_payment_not_found", 404);
    const response = reply({ handle, chainId: 100, funding });
    response.headers.set("cache-control", "private, no-store");
    return response;
  }
  const reservation = /^\/api\/live\/setup\/reserve\/([a-f0-9]{64})$/.exec(url.pathname);
  if (reservation) {
    insist(request.method === "POST", "method_not_allowed", 405);
    insist(!url.search, "invalid_request", 400);
    const handle = reservation[1]!;
    // Never a member's session, also for a page opened before the payer had one:
    // a member's address cannot pay on Gnosis.
    const session = await payerWrite(request, env.DB, context, { kind: "live-invite", handle }, now());
    await requireEmptyPost(request);
    const owner = env.LIVE_PAID_OWNER, hostWallet = liveHostWallet(env);
    insist(orderQuote && checkout &&
      hostWallet && owner && paidStart?.owner === owner, "live_order_unavailable", 503);
    const { ports } = await authority();
    const eligible = () => livePaidWriterMatches(ports.liveTransport, env, owner);
    insist(eligible(), "live_purchase_required", 409);
    const setup = await invitedSetup(env, context.communityId, hostWallet, owner, handle);
    insist(setup, "live_invitation_not_found", 404);
    await requireCurrentSetup(env, setup);
    const setupId = setup.id;
    const payer = session.wallet.toLowerCase();
    insist(payer !== owner, "live_reservation_unavailable", 409);
    await reserveLiveOrder(env.DB, owner, {
      communityId: context.communityId, setupId, accountId: setup.accountId, hostWallet,
    }, payer, async scope => {
      const terms = await orderQuote(scope);
      // The host may have made a new invitation while the price was read.
      await requireLatestInvitation(env, setup);
      return terms;
    }, eligible, now,
    // Not asked for an order that is already reserved: its payer goes on.
    async () => {
      await requireLatestInvitation(env, setup);
      const scope = [env, context.communityId, setup.accountId, hostWallet, owner] as const;
      const { released, copied } = await paidOrderHolds(...scope, paidStart);
      insist(!copied.length, "live_reservation_unavailable", 409);
      // The insert itself refuses beside a known order. Only an expired one needs the chain.
      if (paidStart && !await currentReservedSetup(...scope, now)) {
        // Read before the chain, so that a payment cannot arrive between the two.
        const opened = await openedPayments(env, { communityId: context.communityId, accountId: setup.accountId, hostWallet, owner }, now());
        insist(!await latePayment(...scope, now, paidStart), "live_reservation_unavailable", 409);
        requireNoneOnItsWay(opened);
        await requireLiveOffer(env, context.origin);
      }
      return released;
    }).catch(error => {
      if (error instanceof CommunityError) throw error;
      throw new CommunityError("live_order_unavailable", 503);
    });
    const response = reply({ reserved: true });
    response.headers.set("cache-control", "private, no-store");
    return response;
  }
  const shareRead = request.method === "GET"
    ? /^\/api\/live\/setup\/([a-f0-9-]{36})\/payment-link$/.exec(url.pathname) : null;
  if (url.pathname === "/api/live/reserved-setup" || shareRead) {
    const owner = env.LIVE_PAID_OWNER, host = liveHostWallet(env);
    const address = /^0x(?!0{40}$)[0-9a-f]{40}$/;
    insist(checkout && owner && address.test(owner) && host && address.test(host) &&
      owner !== host && !("LIVE_SWARM_POSTAGE_BATCH_ID" in env), "live_payment_not_found", 404);
    insist(request.method === "GET", "method_not_allowed", 405);
    insist(!url.search && request.body === null, "invalid_request", 400);
    const session = await accountSession(request, env.DB, context);
    insist(session.wallet.toLowerCase() === host, "live_payment_not_found", 404);
    const otherOrders = new Set<string>();
    const current = await currentReservedSetup(env, context.communityId, session.account_id, host, owner, now, paidStart,
      order => otherOrders.add(order))
      .catch(() => { throw new CommunityError("live_payment_unavailable", 503); });
    const setupId = current?.setupId ?? null;
    const invitation = setupId || shareRead ? null
      : await waitingInvitation(env, context.communityId, session.account_id, host, owner)
        .catch(() => { throw new CommunityError("live_payment_unavailable", 503); });
    // Why the next price has to wait, and how long.
    const heldAt = now();
    const heldUntilMs = setupId || shareRead ? undefined : (await openedPayments(env, {
      communityId: context.communityId, accountId: session.account_id, hostWallet: host, owner,
    }, heldAt).catch(() => { throw new CommunityError("live_payment_unavailable", 503); })).heldUntilMs;
    const latestOther = !setupId && !shareRead && otherOrders.size > 0
      ? await env.DB.prepare(`SELECT nonce FROM live_paid_orders
          WHERE community_id=? AND account_id=? AND host_wallet=? AND owner=?
          ORDER BY expires_ms DESC, setup_id DESC LIMIT 1`)
        .bind(context.communityId, session.account_id, host, owner).first<{ nonce: string }>()
        .catch(() => null)
      : null;
    const otherPurchase = !!latestOther && otherOrders.has(latestOther.nonce);
    let payload: {
      setupId: string | null; invitation?: { title: string; reservationPath: string };
      heldUntilMs?: number; heldForMs?: number; otherPurchase?: true;
    } | { sponsorUrl: string } =
      {
        setupId,
        ...(invitation ? { invitation } : {}),
        ...(heldUntilMs ? { heldUntilMs, heldForMs: Math.max(0, heldUntilMs - heldAt) } : {}),
        ...(otherPurchase ? { otherPurchase: true as const } : {}),
      };
    if (shareRead) {
      insist(setupId && setupId === shareRead[1], "live_payment_not_found", 404);
      // Only recover a previously issued handle. Never mint a pointer on GET.
      const issued = await reservedPaymentLink(env.DB, owner, {
        communityId: context.communityId, setupId, hostWallet: host, accountId: session.account_id,
      }).catch(() => { throw new CommunityError("live_payment_unavailable", 503); });
      insist(issued && current && issued.link.order === current.order, "live_payment_not_found", 404);
      insist(await verifyPaymentLink(env, issued, "recover"), "live_payment_not_found", 404);
      payload = { sponsorUrl: "/api/public/live-payment/" + issued.handle };
    }
    const response = reply(payload);
    response.headers.set("cache-control", "private, no-store");
    return response;
  }
  if (url.pathname.startsWith("/api/public/live-payment/")) {
    insist(request.method === "GET", "method_not_allowed", 405);
    insist(!url.search, "invalid_request", 400);
    const handle = /^\/api\/public\/live-payment\/([a-f0-9]{64})$/.exec(url.pathname)?.[1];
    const owner = env.LIVE_PAID_OWNER, host = liveHostWallet(env);
    const address = /^0x(?!0{40}$)[0-9a-f]{40}$/;
    insist(handle && checkout && owner && address.test(owner) && host && address.test(host) &&
      owner !== host && !("LIVE_SWARM_POSTAGE_BATCH_ID" in env), "live_payment_not_found", 404);
    let funding;
    try {
      const payment = await storedPaymentLink(env, context.communityId, host, owner, handle);
      if (payment) {
        const { link, setup } = payment;
        funding = await publicLivePayment(env.DB, link, now(),
          tx => releasedOrder(env.MEDIA, link.communityId, link.setupId, link.order, tx));
        // Keep the terms and receipt readable, with no remaining offer.
        if (funding?.phase === "review" && !await currentPaidSetup(env, setup))
          funding = { ...funding, phase: "expired", expiresInMs: 0 };
      }
    } catch {
      throw new CommunityError("live_payment_unavailable", 503);
    }
    insist(funding, "live_payment_not_found", 404);
    const response = reply({ funding });
    response.headers.set("cache-control", "no-store");
    return response;
  }
  const setupItem = /^\/api\/live\/setup\/([a-f0-9-]{36})(\/go-live|\/payment-link)?$/.exec(url.pathname);
  const broadcastItem = /^\/api\/live\/broadcast\/([a-f0-9-]{36})(\/end|\/journal|\/heartbeat|\/resume)?$/.exec(url.pathname);
  const broadcastFile = /^\/api\/live\/broadcast\/([a-f0-9-]{36})\/file\/([^/]+)$/.exec(url.pathname);
  const publicLive = /^\/api\/public\/live\/(0x[0-9a-f]{64})(?:\/([^/]+))?$/.exec(url.pathname);
  const publicLiveSlug = /^\/api\/public\/live-post\/([a-z0-9][a-z0-9-]{1,80})$/.exec(url.pathname);
  if (
    url.pathname !== "/api/live/active" &&
    url.pathname !== "/api/live/setup" &&
    !setupItem &&
    !broadcastItem &&
    !broadcastFile &&
    !publicLive &&
    !publicLiveSlug
  )
    return null;
  insist(!url.search, "invalid_request", 400);
  const captureId = request.headers.get("x-live-capture");
  if (captureId !== null)
    insist(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(captureId), "invalid_request", 400);
  const nowMs = now();
  if (publicLive?.[2]) {
    const shared = await sharedPublicPlaylist(request, env, context.communityId, publicLive[1]!, publicLive[2], now, authority);
    if (shared) return shared;
  }
  const livePorts = await resolveLivePorts(env, authority);
  const configuredTransport = livePorts.liveTransport;

  function metadata(stored: StoredLiveBroadcast, admitted: boolean) {
    const broadcast = publicBroadcast(stored, env.PUBLIC_REPORT_URL, nowMs);
    if (!admitted || !chatOpen(stored, now())) {
      closeLiveChat(env.DB, stored);
      return reply({ broadcast });
    }
    if (!request.headers.has(CHAT_HEADER) || !liveHostWallet(env) ||
        stored.communityId !== context.communityId) return reply({ broadcast });
    return reply({ broadcast, chat: chatWindow(request, env.DB, stored) });
  }
  if (publicLiveSlug) {
    insist(request.method === "GET", "method_not_allowed", 405);
    const { stored, admitted } = await storedBySlug(env.DB, env.MEDIA, context.communityId, publicLiveSlug[1]!);
    insist(stored && stored.slug === publicLiveSlug[1], "live_broadcast_not_found", 404);
    return metadata(stored, admitted);
  }

  if (publicLive) {
    insist(request.method === "GET" || request.method === "HEAD", "method_not_allowed", 405);
    const postId = publicLive[1]!;
    const visibleAuthority = await visibleBroadcastAuthority(env.DB, context.communityId, "post_id", postId);
    const legacyStored = visibleAuthority ? null : await legacyBroadcastByPostId(env.MEDIA, context.communityId, postId);
    const adopted = legacyStored && await adoptLegacyBroadcast(env.DB, legacyStored);
    const stored = visibleAuthority?.broadcast ?? legacyStored;
    insist(stored && stored.postId === postId, "live_broadcast_not_found", 404);
    if (!publicLive[2]) return metadata(stored, visibleAuthority?.admissionState === "live");
    const path = publicLive[2]!;
    const privateRead = "LIVE_PRIVATE_WRITER" in env;
    const refusal = publicFileRefusal(stored, path, privateRead ? now() : nowMs);
    if (refusal) throw refusal;
    const headers = publicFileHeaders(path);
    const playbackTransport = broadcastTransport(stored, configuredTransport);
    if (playbackTransport) {
      const bytes = path.endsWith(".m3u8")
        ? await playbackTransport.readPlaylist(stored, undefined, privateRead || request.headers.get("x-pirate-live-playlist") === "relative")
        : await playbackTransport.readMedia(stored, path, privateRead && env.LIVE_WAIT_UNTIL
          ? env[privateFileRelease]?.share?.(env.DB, env.LIVE_WAIT_UNTIL) : undefined);
      insist(bytes, "live_media_not_found", 404);
      if (privateRead) {
        const release = env[privateFileRelease];
        // The initial lookup or adoption already proved the table exists.
        // Spend the two remaining reads on visibility either side of HEAD.
        const known = release ? visibleAuthority?.history ?? adopted : undefined;
        const refresh = async () => {
          const current = (await visibleBroadcastAuthority(env.DB, context.communityId, "post_id", postId, known ?? undefined))?.broadcast;
          return () => {
            insist(current && current.id === stored.id && current.communityId === context.communityId &&
              current.postId === postId && current.mediaTransport === "swarm", "live_broadcast_not_found", 404);
            const refused = publicFileRefusal(current, path, now());
            if (refused) throw refused;
            // A slower feed attempt can retire the winner during either wait.
            insist(env.LIVE_PAID_OWNER && livePaidWriterMatches(playbackTransport, env, env.LIVE_PAID_OWNER),
              "live_paid_writer_invalid", 503);
          };
        };
        const decide = await refresh();
        decide();
        if (release) release.refresh = refresh;
      }
      const bodyBytes = new Uint8Array(bytes.byteLength);
      bodyBytes.set(bytes);
      return new Response(request.method === "HEAD" ? null : bodyBytes, { headers });
    }
    const objectKey = broadcastFileKey(context.communityId, stored.id, path);
    const media = await env.MEDIA.get(objectKey);
    insist(media, "live_media_not_found", 404);
    if (media.etag) headers.set("etag", media.etag);
    return new Response(request.method === "HEAD" ? null : media.body, { headers });
  }

  if (url.pathname === "/api/live/active") {
    insist(request.method === "GET", "method_not_allowed", 405);
    const session = await accountSession(request, env.DB, context);
    if (paidLiveSelected(env)) requirePaidHost(env, session, configuredTransport);
    else requireLiveHost(env, session, livePorts);
    const row = boundAuthority(await env.DB.prepare(
      `SELECT community_id,broadcast_id,setup_id,account_id,post_id,broadcast_json,revision,admission_state FROM live_broadcasts
       WHERE community_id=? AND account_id=? AND admission_state='live' LIMIT 1`,
    ).bind(context.communityId, session.account_id).first<Record<string, unknown>>());
    const b = row?.broadcast;
    if (b && (Object.hasOwn(b, "paidAdmission") || paidLiveSelected(env)))
      await readPaidLiveBatch(env.DB, b, requirePaidHost(env, session, configuredTransport));
    const active = row && b?.hostCapture && b.mediaTransport === "swarm" && !captureExpired(b.hostCapture, nowMs)
      ? { id: b.id, title: b.title, revision: row.revision, interrupted: !!hostView(b).interrupted } : null;
    const response = reply({ active });
    response.headers.set("cache-control", "private, no-store");
    return response;
  }

  if (url.pathname === "/api/live/setup") {
    insist(request.method === "POST", "method_not_allowed", 405);
    const session = await authenticatedWrite(request, env.DB, context);
    requireSetupHost(env, session, livePorts, paidStart);
    await requireLiveSessionTime(request, env.DB, session, nowMs);
    const body = object(await jsonBody(request));
    exact(body, ["requestId", "title"]);
    const requestId = text(body.requestId, 128);
    insist(/^[a-zA-Z0-9_-]{16,128}$/.test(requestId), "invalid_request", 400);
    const title = text(body.title, 300).trim();
    insist(title, "invalid_request", 400);
    const idemKey = requestKey(context.communityId, session.account_id, requestId);
    // The invitation precedes a payer. It is separate from the public status link.
    const invitationOwner = orderQuote && paidStart?.owner;
    const host = session.wallet.toLowerCase();
    if (invitationOwner) insist(checkout &&
      livePaidWriterMatches(configuredTransport, env, invitationOwner), "live_purchase_required", 409);
    async function respond(setup: StoredLiveSetup, status: number) {
      const view = setupView(setup, nowMs);
      if (!invitationOwner) return reply({ setup: view }, status);
      insist(setup.communityId === context.communityId && setup.accountId === session.account_id &&
        setup.title === title, "live_setup_conflict", 409);
      const handle = invitationHandle(setup, host, invitationOwner);
      const pointer = invitationKey(context.communityId, handle);
      await env.MEDIA.put(pointer, JSON.stringify({ setupId: setup.id }), {
        onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" },
      });
      const saved = await readJson<{setupId?: unknown}>(env.MEDIA, pointer);
      insist(saved?.setupId === setup.id, "live_order_unavailable", 503);
      await writeJson(env.MEDIA, latestInvitationKey(context.communityId, session.account_id), { setupId: setup.id });
      const response = reply({ setup: view, reservationPath: "/api/live/setup/reserve/" + handle }, status);
      response.headers.set("cache-control", "private, no-store");
      return response;
    }
    // Claim the paid setup ID before writing the setup.
    // A retry can complete an interrupted write using the winning request.
    let id: string = crypto.randomUUID(), created = nowMs, status = 201;
    const returnId = paidStart ? (await returnHold(env))?.returnId : undefined;
    if (paidStart) {
      const claim = { id, returnId, host: session.wallet.toLowerCase(), owner: paidStart.owner, created, titleHash: hashJson(title) };
      const won = await env.MEDIA.put(idemKey, JSON.stringify(claim), {
        onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" },
      });
      if (!won) {
        const prior = await readJson<typeof claim>(env.MEDIA, idemKey);
        insist(prior && prior.returnId === returnId && prior.host === claim.host && prior.owner === claim.owner &&
          prior.titleHash === claim.titleHash && typeof prior.id === "string" && /^[a-f0-9-]{36}$/.test(prior.id) &&
          Number.isSafeInteger(prior.created), "live_setup_conflict", 409);
        id = prior.id;
        created = prior.created;
        status = 200;
      }
    } else {
      const existingPointer = await readJson<{ id?: unknown }>(env.MEDIA, idemKey);
      if (existingPointer && typeof existingPointer.id === "string") {
        const existing = validSetup(await readJson<StoredLiveSetup>(env.MEDIA, key(context.communityId, existingPointer.id)));
        insist(existing, "live_setup_not_found", 404);
        insist(existing.paidOwner === undefined, "live_setup_conflict", 409);
        return reply({ setup: setupView(existing, nowMs) });
      }
    }
    const stored: StoredLiveSetup = {
      schema: LIVE_VERSION,
      ...(paidStart ? { paidOwner: paidStart.owner, returnId } : {}),
      id,
      communityId: context.communityId,
      accountId: session.account_id,
      title,
      replayHours: REPLAY_HOURS,
      createdAtMs: created,
      updatedAtMs: created,
    };
    if (paidStart) {
      const setupKey = key(context.communityId, id);
      await env.MEDIA.put(setupKey, JSON.stringify(stored), {
        onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" },
      });
      const saved = validSetup(await readJson<StoredLiveSetup>(env.MEDIA, setupKey));
      insist(saved && saved.id === id && saved.communityId === context.communityId &&
        saved.accountId === session.account_id && saved.title === title &&
        saved.paidOwner === paidStart.owner && saved.returnId === returnId && saved.createdAtMs === created, "live_setup_conflict", 409);
      return respond(saved,status);
    }
    await writeJson(env.MEDIA, key(context.communityId, id), stored);
    await writeJson(env.MEDIA, idemKey, { id });
    return reply({ setup: setupView(stored, nowMs) }, 201);
  }

  if (setupItem) {
    const id = setupItem[1]!;
    const read = request.method === "GET";
    const session = read
      ? await accountSession(request, env.DB, context)
      : await authenticatedWrite(request, env.DB, context);
    const stored = validSetup(await readJson<StoredLiveSetup>(env.MEDIA, key(context.communityId, id)),
      { setupId: id, communityId: context.communityId, accountId: session.account_id });
    insist(stored, "live_setup_not_found", 404);
    if (setupItem[2]) insist(request.method === "POST", "method_not_allowed", 405);
    if (setupItem[2] || paidStart || paidLiveSelected(env))
      requireSetupHost(env, session, livePorts, paidStart);
    if (setupItem[2] === "/payment-link")
      insist(paidStart && stored.paidOwner === paidStart.owner, "live_payment_not_found", 404);
    insist(stored.paidOwner === paidStart?.owner, "live_purchase_required", 409);
    if (!setupItem[2]) {
      insist(read, "method_not_allowed", 405);
      return reply({ setup: setupView(stored, nowMs) });
    }
    const binding = { communityId: context.communityId, setupId: id,
      accountId: session.account_id, hostWallet: session.wallet.toLowerCase() };
    if (paidStart) {
      await requireEmptyPost(request);
      await requireCurrentSetup(env, stored);
    }
    if (setupItem[2] === "/payment-link") {
      // The authenticated paid host can issue before a purchase exists.
      insist(checkout && paidStart, "live_payment_not_found", 404);
      const issued = await reservedPaymentLink(env.DB, paidStart.owner, binding)
        .catch(() => { throw new CommunityError("live_payment_unavailable", 503); });
      insist(issued, "live_payment_not_found", 404);
      const current = await currentReservedSetup(env, context.communityId, session.account_id,
        binding.hostWallet, paidStart.owner, now, paidStart)
        .catch(() => { throw new CommunityError("live_payment_unavailable", 503); });
      insist(current?.setupId === id && current.order === issued.link.order, "live_payment_not_found", 404);
      // Eligibility can change while the reservation and setup are being read.
      insist(livePaidWriterMatches(livePorts.liveTransport, env, paidStart.owner), "live_purchase_required", 409);
      await verifyPaymentLink(env, issued, "issue");
      const response = reply({ sponsorUrl: "/api/public/live-payment/" + issued.handle });
      response.headers.set("cache-control", "private, no-store");
      return response;
    }
    // Without heartbeats nothing would ever end a live whose page has gone.
    insist(captureId, "live_capture_changed", 409);
    // Keep observation deadlines in memory only. Legacy adoption, a queued
    // INSERT or a delayed retry lookup can outlive the last verified read.
    let validThrough = 0, startByMs = 0;
    const readPurchase = (reader: LiveStartAdmission) => checkedPurchase({
      owner: reader.owner,
      async read(scope) {
        const p = await reader.read(scope);
        // A released order cannot start. A broadcast that already started with
        // it keeps its own retries.
        if (p && await releasedOrder(env.MEDIA, context.communityId, id, p.order, p.tx) &&
          !await orderStarted(env.DB, context.communityId, id)) return null;
        if (p) validThrough = Math.min(p.verifiedAt + 60_000, p.observedAt + 60_000, p.fundedUntilMs - 1);
        // The paid storage runs down. Later than this it no longer covers a replay.
        if (p) startByMs = p.fundedUntilMs - minRemainingSeconds * 1000;
        return p;
      },
    }, binding, now);
    const paid = paidStart === undefined ? undefined : await readPurchase(paidStart);
    const checkExisting = (row: StoredLiveBroadcast) => {
      if (paid || Object.hasOwn(row, "paidAdmission")) {
        requireSetupHost(env, session, livePorts, paidStart);
        const saved = row.paidAdmission;
        insist(paid && now() <= validThrough && saved?.binding === paid.binding &&
          saved.order === paid.order && saved.tx === paid.tx && saved.batch === paid.batch &&
          saved.writer?.schema === paid.writer.schema && saved.writer.digest === paid.writer.digest &&
          saved.writer.batchId === paid.writer.batchId &&
          row.accountId === session.account_id && row.setupId === id && row.communityId === context.communityId,
          "live_purchase_required", 409);
        // Only the current capture can recover a lost start reply. A retry
        // must neither attach a capture to an old row nor renew its lease.
        insist(row.hostCapture && row.hostCapture.id === captureId, "live_capture_changed", 409);
        if (row.state === "live") {
          insist(!captureExpired(row.hostCapture, Date.now()), "live_capture_expired", 409);
        }
      }
      return hostView(row);
    };
    const current = setupView(stored, nowMs);
    const authorityTable = await liveBroadcastTableExists(env.DB);
    if (authorityTable) {
      let existingAuthority = await broadcastAuthorityBySetup(env.DB, context.communityId, id);
      // Read again after retiring it. A simultaneous start may have won.
      if (existingAuthority && paid && await retireFailedStart(env.DB, existingAuthority))
        existingAuthority = await broadcastAuthorityBySetup(env.DB, context.communityId, id);
      if (existingAuthority) return reply({ setup: current, broadcast: checkExisting(existingAuthority.broadcast) });
    } else {
      insist(!paid, "live_admission_migration_required", 503);
      const pointer = await readJson<{ id?: unknown }>(env.MEDIA, `live/${context.communityId}/setup/${id}/broadcast.json`);
      if (pointer && typeof pointer.id === "string") {
        const existing = await legacyBroadcastById(env.MEDIA, context.communityId, pointer.id);
        insist(existing, "live_broadcast_not_found", 404);
        return reply({ setup: current, broadcast: existing });
      }
      insist(false, "live_admission_migration_required", 503);
    }
    await requireReleased(env, "broadcasts");
    await requireLiveSessionTime(request, env.DB, session, nowMs);
    const broadcastId = crypto.randomUUID();
    const postId = publicId();
    const slug = liveSlug(stored.title, postId);
    const broadcast: StoredLiveBroadcast = {
      schema: LIVE_BROADCAST_VERSION,
      id: broadcastId,
      setupId: id,
      ...(paid ? { paidAdmission: paid } : {}),
      authorId: session.author_id,
      communityId: context.communityId,
      accountId: session.account_id,
      postId,
      slug,
      postPath: livePostPath(slug),
      title: stored.title,
      state: "live",
      startedAtMs: nowMs,
      hostCapture: { id: captureId, lastAtMs: nowMs },
      replayUntilMs: nowMs + current.replayHours * 60 * 60 * 1000,
      playlistPath: "live.m3u8",
      mediaTransport: configuredTransport
        ? "swarm"
        : (insist(livePorts.allowLocalDiskFixture === true, "live_swarm_transport_unavailable", 503), "local-service"),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    for (const legacy of await legacyLiveBroadcasts(env.MEDIA, context.communityId, env.DB))
      await adoptLegacyBroadcast(env.DB, legacy);
    const upgradedExisting = await broadcastAuthorityBySetup(env.DB, context.communityId, id);
    if (upgradedExisting) return reply({ setup: current, broadcast: checkExisting(upgradedExisting.broadcast) });
    const active = await env.DB.prepare(
      `SELECT broadcast_id FROM live_broadcasts WHERE community_id=? AND admission_state IN ('preparing','live') LIMIT 1`,
    ).bind(context.communityId).first<Record<string, unknown>>();
    if (active && paid) {
      // A simultaneous same-setup insert may have won after the first lookup.
      const winner = await broadcastAuthorityBySetup(env.DB, context.communityId, id);
      if (winner) return reply({ setup: current, broadcast: checkExisting(winner.broadcast) });
    }
    insist(!active, "live_broadcast_active", 409);
    if (paidStart) {
      // A refusal here leaves the payment as it is, for a start once there is room.
      await requireStartRoom(env, context.origin, startByMs);
      const fresh = await readPurchase(paidStart);
      insist(paid && paid.binding === fresh.binding, "live_purchase_required", 409);
      requireSetupHost(env, session, livePorts, paidStart);
    }
    // Compare and consume in the INSERT itself. Never reserve a claim in a
    // preceding write that can outlive a failed or competing admission.
    // Start the paid heartbeat window in the winning statement, after both
    // purchase reads, legacy adoption and any wait for the database writer.
    const values = paid ? `SELECT ?,?,?,?,?,?,?,'preparing',
        json_set(?, '$.hostCapture.lastAtMs', CAST(unixepoch('subsec') * 1000 AS INTEGER)),0,?,?
      WHERE CAST(unixepoch('subsec') * 1000 AS INTEGER) <= ?
        AND NOT EXISTS (SELECT 1 FROM live_broadcasts
        WHERE json_extract(broadcast_json,'$.paidAdmission.order')=?
           OR json_extract(broadcast_json,'$.paidAdmission.tx')=?
           OR json_extract(broadcast_json,'$.paidAdmission.batch')=?)`
      : "VALUES (?,?,?,?,?,?,?,'preparing',?,0,?,?)";
    await env.DB.prepare(
      `INSERT OR IGNORE INTO live_broadcasts
       (community_id,broadcast_id,setup_id,account_id,author_id,post_id,slug,admission_state,broadcast_json,revision,created_at_ms,updated_at_ms)
       ${values}`,
    ).bind(
      context.communityId, broadcastId, id, session.account_id, session.author_id ?? null,
      postId, slug, JSON.stringify(broadcast), nowMs, nowMs,
      ...(paid ? [validThrough, paid.order, paid.tx, paid.batch] : []),
    ).run();
    const admittedAuthority = await broadcastAuthorityBySetup(env.DB, context.communityId, id);
    if (!admittedAuthority) {
      const conflictingActive = await env.DB.prepare(
        `SELECT broadcast_id FROM live_broadcasts WHERE community_id=? AND admission_state IN ('preparing','live') LIMIT 1`,
      ).bind(context.communityId).first<Record<string, unknown>>();
      insist(!conflictingActive, "live_broadcast_active", 409);
      insist(!paid, "live_purchase_required", 409);
      insist(false, "live_broadcast_not_found", 404);
    }
    return reply({ setup: current, broadcast: checkExisting(admittedAuthority.broadcast) },
      admittedAuthority.broadcast.id === broadcastId ? 201 : 200);
  }

  const item = broadcastItem ?? broadcastFile;
  const id = item![1]!;
  const read = request.method === "GET";
  const session = read
    ? await accountSession(request, env.DB, context)
    : await authenticatedWrite(request, env.DB, context);
  const broadcastOwnerAuthority = await broadcastAuthority(env.DB, context.communityId, id);
  const stored = broadcastOwnerAuthority?.broadcast ?? await legacyBroadcastById(env.MEDIA, context.communityId, id);
  insist(
    stored && stored.accountId === session.account_id && stored.communityId === context.communityId,
    "live_broadcast_not_found",
    404,
  );
  // Resume, heartbeat, status, upload and End follow the private winning row.
  // Recovery never tries to reconstruct a purchase from an observation.
  const paidRow = Object.hasOwn(stored, "paidAdmission");
  if (paidRow) {
    const selection = requirePaidHost(env, session, configuredTransport);
    await readPaidLiveBatch(env.DB, stored, selection);
    insist(livePaidWriterMatches(configuredTransport, env, selection.paidOwner), "live_purchase_required", 409);
  } else if (stored.mediaTransport === "swarm") {
    insist(!paidLiveSelected(env) && !isPaidLiveWriter(configuredTransport), "live_purchase_required", 409);
  }
  const capture = stored.hostCapture;
  if (broadcastItem?.[2] === "/resume") {
    insist(request.method === "POST", "method_not_allowed", 405);
    if (!paidRow) requireLiveHost(env, session, livePorts);
    const body = object(await jsonBody(request));
    exact(body, ["revision"]);
    insist(captureId && typeof body.revision === "number" && Number.isSafeInteger(body.revision), "invalid_request", 400);
    insist(capture && broadcastOwnerAuthority?.admissionState === "live" && !captureExpired(capture, Date.now()),
      "live_capture_expired", 409);
    const sameResume = (current: HostCapture) => current.id === captureId &&
      current.continuation?.revision === body.revision && current.failedAtMs === undefined;
    if (sameResume(capture)) return reply({ broadcast: hostView(stored) });
    const transport = broadcastTransport(stored, configuredTransport);
    insist(transport?.resume && capture.id !== captureId && broadcastOwnerAuthority.revision === body.revision &&
      Date.now() >= interruptionAt(capture), "live_capture_changed", 409);
    try {
      await transport.resume(stored, body.revision, captureId);
    } catch (error) {
      if (!(error instanceof CommunityError) || error.status !== 409) throw error;
      // A competing Resume or grace recovery can win during playlist verification
      // as well as at the final conditional write. Read the winner and its clock together.
      const row = await env.DB.prepare(
        `SELECT admission_state,broadcast_json,revision,CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now_ms
         FROM live_broadcasts WHERE community_id=? AND broadcast_id=?`,
      ).bind(context.communityId, id).first<Record<string, unknown>>();
      const current = authorityFromRow(row);
      const latest = current?.broadcast.hostCapture;
      if (!row || !current || !latest) throw error;
      insist(latest.id === capture.id || latest.id === captureId, "live_capture_changed", 409);
      insist(current.broadcast.endReason !== "grace_expired" &&
        !captureExpired(latest, Math.max(Date.now(), Number(row.now_ms))), "live_capture_expired", 409);
      if (current.admissionState === "live" && sameResume(latest))
        return reply({ broadcast: hostView(current.broadcast) });
      throw error;
    }
    return reply({ broadcast: { ...hostView(stored), interrupted: false } });
  }
  if (!read && capture) insist(capture.id === captureId, "live_capture_changed", 409);
  if (broadcastItem?.[2] === "/heartbeat") {
    insist(request.method === "POST", "method_not_allowed", 405);
    if (!paidRow) requireLiveHost(env, session, livePorts);
    const body = object(await jsonBody(request));
    // A page from before this field never sends it. Absent means on.
    exact(body, "micOff" in body ? ["failed", "micOff"] : ["failed"]);
    insist(typeof body.failed === "boolean" && (body.micOff === undefined || typeof body.micOff === "boolean"), "invalid_request", 400);
    insist(stored.endReason !== "grace_expired", "live_capture_expired", 409);
    insist(stored.state === "live", "live_broadcast_ended", 409);
    insist(capture && broadcastOwnerAuthority, "live_capture_changed", 409);
    const at = Date.now();
    // Use the committed pulse for both expiry and the failure boundary. An
    // older healthy pulse must not change the revision offered to Resume.
    const lastAt = "json_extract(broadcast_json,'$.hostCapture.lastAtMs')";
    const heartbeat = body.failed
      ? `'$.hostCapture.failedAtMs', MIN(?, ${lastAt} + ${LIVE_SILENCE_MS})`
      : `'$.hostCapture.lastAtMs', ?, '$.hostCapture.micOff', json('${body.micOff === true}')`;
    const result = await env.DB.prepare(
      `UPDATE live_broadcasts SET broadcast_json=json_set(broadcast_json, ${heartbeat}),
         updated_at_ms=MAX(updated_at_ms, ?), revision=revision+1
       WHERE community_id=? AND broadcast_id=? AND admission_state IN ('preparing','live')
       AND json_extract(broadcast_json,'$.hostCapture.id')=?
       AND json_extract(broadcast_json,'$.hostCapture.failedAtMs') IS NULL
       AND ${lastAt} > ? ${body.failed ? "" : `AND ${lastAt} < ?`}`,
    ).bind(at, at, context.communityId, id, capture.id,
      at - LIVE_SILENCE_MS - LIVE_GRACE_MS, ...(body.failed ? [] : [at])).run();
    if (result.meta.changes !== 1) {
      // A repeat failure must preserve the original deadline. A stale
      // healthy pulse is harmless only if the capture is still healthy.
      const current = await broadcastAuthority(env.DB, context.communityId, id);
      const latest = current?.broadcast.hostCapture;
      insist(current && latest?.id === capture.id, "live_capture_changed", 409);
      insist(current.broadcast.endReason !== "grace_expired", "live_capture_expired", 409);
      insist(current.admissionState === "preparing" || current.admissionState === "live", "live_broadcast_ended", 409);
      insist(!captureExpired(latest, Date.now()), "live_capture_expired", 409);
      insist(body.failed ? latest.failedAtMs !== undefined : latest.failedAtMs === undefined && latest.lastAtMs >= at,
        "live_capture_changed", 409);
    }
    return reply({ received: true });
  }
  if (broadcastFile) {
    if (capture) insist(!captureExpired(capture, Date.now()), "live_capture_expired", 409);
    insist(request.method === "PUT", "method_not_allowed", 405);
    insist(stored.state === "live", "live_broadcast_ended", 409);
    const path = broadcastFile[2]!;
    insist(validFileName(path), "invalid_request", 400);
    const timing = request.headers.get("x-live-segment-timing");
    if (timing !== null)
      insist(capture && /^segment-[1-9]\d*\.m4s$/.test(path) && segmentTiming(timing), "invalid_live_media", 400);
    const length = Number(request.headers.get("content-length") ?? "0");
    insist(Number.isSafeInteger(length) && length > 0 && length <= 16 * 1024 * 1024, "invalid_live_media", 400);
    // The page sends a refused segment again for 20 seconds. Only new segments are refused: the
    // playlist, End and the replay still fit into the reserve.
    const [body, disk] = await Promise.all([
      request.arrayBuffer(),
      path.startsWith("segment-") ? readMediaDisk(env.COMMUNITY_PIN_SERVICE, context.origin) : undefined,
    ]);
    insist(body.byteLength === length, "invalid_live_media", 400);
    insist(disk === undefined || disk.bytes >= length, "live_disk_full", 507);
    // Recheck the session after reading the body so sign-out-everywhere stops
    // an upload that was already streaming before any bytes are committed.
    await authenticatedWrite(request, env.DB, context);
    const uploadTransport = broadcastTransport(stored, configuredTransport);
    const captureHeader = Number(request.headers.get("x-live-capture-completed-at-ms"));
    const captureCompletedAtMs = Number.isSafeInteger(captureHeader) && captureHeader > 0 ? captureHeader : undefined;
    if (uploadTransport) {
      // Swarm stores immutable versions in accept(). A delayed or rejected
      // request must never overwrite a previously accepted object.
      await uploadTransport.accept({
        broadcast: stored,
        ...(capture ? { captureId: capture.id, continuation: capture.continuation } : {}),
        orderedCapture: request.headers.get("x-live-upload-order") === "contiguous",
        ...(timing ? { segmentTiming: timing } : {}),
        path,
        bytes: new Uint8Array(body),
        contentType: contentType(path),
        ...(captureCompletedAtMs ? { captureCompletedAtMs } : {}),
      });
    } else {
      await env.MEDIA.put(broadcastFileKey(context.communityId, id, path), body, {
        httpMetadata: { contentType: contentType(path) },
      });
    }
    // For a D1-backed capture, Swarm accept has already fenced and journaled
    // this PUT. The publisher checks admission after playlist confirmation.
    // Keep synchronous admission for local storage and legacy uploads.
    if (!uploadTransport || !broadcastOwnerAuthority || !capture)
      await admitIfPlayable(env, configuredTransport, stored);
    return reply({ stored: true }, 201);
  }
  if (!broadcastItem![2]) {
    insist(read, "method_not_allowed", 405);
    await admitIfPlayable(env, configuredTransport, stored);
    const readTransport = broadcastTransport(stored, configuredTransport);
    const publication = readTransport ? await readTransport.status(stored) : localPublication();
    return reply({ broadcast: { ...hostView(stored), publication } });
  }
  if (broadcastItem![2] === "/journal") {
    insist(read, "method_not_allowed", 405);
    insist(env.LIVE_SWARM_RECEIPT_DEBUG === "1", "live_broadcast_not_found", 404);
    const journalTransport = broadcastTransport(stored, configuredTransport);
    insist(journalTransport?.journal, "live_publication_journal_unavailable", 404);
    return reply(await journalTransport.journal(stored));
  }
  insist(request.method === "POST", "method_not_allowed", 405);
  exact(await jsonBody(request), []);
  if (stored.state === "ended") return reply({ broadcast: hostView(stored) });
  if (capture) insist(!captureExpired(capture, Date.now()), "live_capture_expired", 409);
  const endTransport = broadcastTransport(stored, configuredTransport);
  let finalizationError: CommunityError | undefined;
  if (endTransport) {
    try {
      await endTransport.finalize(stored, capture?.id);
    } catch (error) {
      if (!(error instanceof CommunityError)) throw error;
      finalizationError = error;
    }
  }
  await admitIfPlayable(env, configuredTransport, stored);
  // Resume can replace the capture while End is waiting on Swarm or the terminal write.
  const readEndAuthority = async () => {
    const current = await broadcastAuthority(env.DB, context.communityId, id);
    if (capture && current) insist(current.broadcast.hostCapture?.id === capture.id, "live_capture_changed", 409);
    return current;
  };
  let cancelUnpublished = false;
  if (finalizationError) {
    const currentAuthority = await readEndAuthority();
    if (currentAuthority?.broadcast.state === "ended") return reply({ broadcast: hostView(currentAuthority.broadcast) });
    if (currentAuthority?.admissionState !== "preparing") throw finalizationError;
    cancelUnpublished = true;
  }
  const terminalWriteAtMs = Date.now();
  const ended: StoredLiveBroadcast = {
    ...stored,
    state: "ended",
    endedAtMs: terminalWriteAtMs,
    updatedAtMs: terminalWriteAtMs,
  };
  const terminalJson = JSON.stringify(ended);
  if (broadcastOwnerAuthority) {
    const writeResult = await env.DB.prepare(
      `UPDATE live_broadcasts SET broadcast_json=?,
       admission_state=CASE WHEN admission_state IN ('live','ended') THEN 'ended' ELSE 'unpublished' END,
       revision=revision+1, updated_at_ms=?
       WHERE community_id=? AND broadcast_id=? AND ${cancelUnpublished ? "admission_state='preparing'" : "admission_state IN ('preparing','live')"}
       ${capture ? "AND json_extract(broadcast_json,'$.hostCapture.id')=?" : ""}`,
    ).bind(terminalJson, terminalWriteAtMs, context.communityId, id, ...(capture ? [capture.id] : [])).run();
    if (writeResult.meta.changes !== 1) {
      const winner = await readEndAuthority();
      if (winner?.broadcast.state === "ended") return reply({ broadcast: hostView(winner.broadcast) });
      if (cancelUnpublished && finalizationError) throw finalizationError;
      throw new CommunityError("live_broadcast_not_found", 404);
    }
  } else {
    await writeJson(env.MEDIA, broadcastKey(context.communityId, id), ended);
  }
  const terminalWriteCompletedAtMs = Date.now();
  closeLiveChat(env.DB, ended);
  const publication = endTransport ? await endTransport.status(ended) : localPublication();
  return reply({ broadcast: { ...hostView(ended), terminalWriteCompletedAtMs, publication } });
}
