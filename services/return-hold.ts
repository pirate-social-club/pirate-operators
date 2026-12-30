import { accountSession, authenticatedWrite, type AuthContext } from "../packages/community/accounts.ts";
import { CommunityError, exact, hashText, insist, jsonBody } from "../packages/community/common.ts";
import { current } from "../packages/rewards/group-slots.ts";
import type { OfferRow, RewardStore } from "../packages/rewards/store.ts";
import { liveSetupKey, type StoredLiveSetup } from "./community-live-setup.ts";
import { LOST_LIVE, REVIEW_LIVE, RETURN_HOLD, RETURN_PERMIT, type LostLive, type ReturnHold } from "./return-hold-file.ts";
import { CURRENT_RETURN, currentReturn, permitDigest, validDigest } from "./return-marker.ts";
import type { UpgradeHold } from "./upgrade-hold.ts";

/** After a return the owner releases each of these on the site. */
export const HELD_WORK = ["broadcasts", "comments", "payouts", "drawings"] as const;
export type HeldWork = (typeof HELD_WORK)[number];
type Held = UpgradeHold & { DB: D1Database; MEDIA?: R2Bucket };

/** Direct Live reads and owner releases need the same evidence, even when
 * the plans binding itself is gone. Never infer a marker from either file. */
export async function returnHold(env: Held): Promise<ReturnHold | null> {
  return (await evidence(env)).hold;
}

async function evidence(env: Held) {
  const marker = await currentReturn(env.DB);
  const plans = env.UPGRADE_HOLD;
  const hold = plans ? await holdFile(plans) : null;
  const permit = plans && await plans.fetch("http://upgrade-hold/" + RETURN_PERMIT);
  const text = permit ? await permit.text() : "";
  if (!permit || permit.status === 404) {
    insist(!marker, "community_return_hold_unconfirmed", 409);
  } else {
    insist(permit.ok, "community_return_unread", 503);
    insist(hold && samePermit(hold, text, marker), "community_return_hold_unconfirmed", 409);
  }
  return { hold, marker: marker?.raw ?? null };
}
/** The host verified the signature. Pin that exact signed record, including
 * the machine, since the same copy can be returned more than once. */
function samePermit(hold: ReturnHold, text: string, marker: Awaited<ReturnType<typeof currentReturn>>) {
  try {
    const signed = JSON.parse(text);
    return signed.body.schema === "pirate.web2-community-return/1" && validDigest(hold.copySha256) &&
      signed.body.copySha256 === hold.copySha256 && (!marker || marker.returnId === hold.returnId &&
        marker.copySha256 === hold.copySha256 && marker.permitSha256 === permitDigest(signed));
  } catch {
    return false;
  }
}
async function holdFile(plans: NonNullable<UpgradeHold["UPGRADE_HOLD"]>): Promise<ReturnHold | null> {
  const answer = await plans.fetch("http://upgrade-hold/" + RETURN_HOLD);
  if (answer.status === 404) return null;
  insist(answer.ok, "community_return_unread", 503);
  const hold = await answer.json<Partial<ReturnHold>>();
  insist(hold.schema === "pirate.community-return-hold/1" && typeof hold.returnId === "string" &&
    /^[0-9a-f]{64}$/.test(hold.returnId), "community_return_unread", 503);
  return hold as ReturnHold;
}
/** They share karaoke_state, so an installed community needs no migration. */
const key = (hold: ReturnHold, work: HeldWork) => `communityReturn:${hold.returnId}:${work}`;
const released = async (db: D1Database, hold: ReturnHold, work: HeldWork) =>
  await db.withSession("first-primary").prepare("SELECT 1 AS yes FROM karaoke_state WHERE key=?")
    .bind(key(hold, work)).first("yes") === 1;

/** An unmarked first install is free. A return needs the owner's release for this work. */
export async function heldAfterReturn(env: Held, work: HeldWork) {
  try {
    const hold = await returnHold(env);
    return hold !== null && !await released(env.DB, hold, work);
  } catch {
    return true;
  }
}
export async function requireReleased(env: Held, work: HeldWork) {
  if (await heldAfterReturn(env, work)) throw new CommunityError(`community_return_${work}_held`, 409);
}

/** A drawing that the copy left unfinished. Entries exist from its closing on. */
export interface ReturnedDrawing {
  offerId: string; songKey: string | null; cutoffAt: number | null;
  entries: { accountId: string; wallet: string }[] | null;
}
/** A server that signs drawings itself has one at most. The operator's own wallet
 * can have opened the next one before the last was settled. */
async function returnedDrawings(store: RewardStore): Promise<ReturnedDrawing[]> {
  const { results } = await store.statement(
    "SELECT * FROM reward_offers WHERE program_id=? AND state NOT IN ('settled','no_prize')", store.program).all<OfferRow>();
  const drawings: ReturnedDrawing[] = results.map((row) => ({
    offerId: row.offer_id, songKey: row.song_key, cutoffAt: row.cutoff_at,
    entries: row.entries_json ? (JSON.parse(row.entries_json) as { accountId: string; wallet: string }[])
      .map(({ accountId, wallet }) => ({ accountId, wallet })) : null,
  }));
  // Its opening was begun, but the chain had not confirmed it when the copy was made.
  const slot = store.profile.mode === "quicknet-6343" ? await current(store) : null;
  if (slot && !slot.disposed && !await store.statement("SELECT 1 AS yes FROM reward_offers WHERE program_id=? AND offer_id=?",
    slot.program_id, slot.offer_id).first()) {
    const terms = store.profile.drawingWallet === undefined ? null : await store.statement(
      "SELECT terms_json FROM reward_drawing_intents WHERE program_id=? AND offer_id=? AND kind='open'",
      slot.program_id, slot.offer_id).first<string>("terms_json");
    const opened = terms ? JSON.parse(terms) as { songKey: string; cutoffAt: number } : null;
    drawings.push({ offerId: slot.offer_id, songKey: opened?.songKey ?? null, cutoffAt: opened?.cutoffAt ?? null, entries: null });
  }
  return drawings.sort((a, b) => a.offerId < b.offerId ? -1 : 1);
}

/** Each lost order keeps the digest of its first return. Its unique nonce
 * links the notice to the community even after another copy. */
async function lostLives(env: Held, communityId: string, hold: ReturnHold) {
  const session = env.DB.withSession("first-primary");
  if (!await session.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='live_paid_orders'").first()) return [];
  const { results } = await session.prepare(`SELECT k.value, o.tx, o.nonce, o.setup_id, o.payer FROM live_paid_orders o
    LEFT JOIN karaoke_state k ON k.key IN (?||o.nonce,?||o.nonce)
    WHERE o.community_id=? AND NOT COALESCE(json_extract(k.value,'$.closed'),0)
      AND (k.key IS NOT NULL OR (o.tx IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM live_broadcasts b WHERE b.community_id=o.community_id AND b.setup_id=o.setup_id
          AND b.admission_state<>'unpublished')))
    ORDER BY o.nonce`).bind(LOST_LIVE, REVIEW_LIVE, communityId)
    .all<{ value: string | null; tx: string | null; nonce: string; setup_id: string; payer: string }>();
  const lives = [];
  for (const row of results) {
    // An expired quote had no notice. Its receipt may have been pinned later,
    // even if confirmation was interrupted. Use the same private binding as
    // host selection so a purchase made on this return stays out of review.
    let notice: Pick<LostLive, "payer" | "paid" | "spent">;
    if (row.value === null) {
      insist(env.MEDIA, "community_return_unread", 503);
      const object = await env.MEDIA.get(liveSetupKey(communityId, row.setup_id));
      const setup = object && JSON.parse(await object.text()) as StoredLiveSetup;
      if (setup?.returnId === hold.returnId) continue;
      notice = { payer: row.payer, paid: true };
    } else notice = JSON.parse(row.value);
    const { payer, paid, spent } = notice;
    const tx = typeof row.tx === "string" && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(row.tx) && row.tx !== row.nonce
      ? row.tx : null;
    if (!paid) {
      // A later receipt supplements the original reservation. It says nothing
      // about whether the broadcast used the storage.
      lives.push({ payer, paid, orderRef: hashText(`live-return:${row.nonce}`).slice(2),
        ...(tx && payer === row.payer && { lateTx: tx }) });
      continue;
    }
    insist(tx, "community_return_unread", 503);
    lives.push({ payer, paid, orderRef: tx, ...(spent && { spent }) });
  }
  return lives;
}

/** GET /api/operator/return, and POST /api/operator/return/release. */
export async function returnReleaseApi(request: Request, env: Held, ports: {
  context: AuthContext;
  /** The owner's wallet, read from the chain for this request. */
  freshController(): Promise<string>;
  /** Null without Rewards. */
  rewards(): RewardStore | null;
  /** The signed settings have no comments, so there are none to start. */
  withoutComments?: boolean;
  now?: () => number;
}) {
  const offered = HELD_WORK.filter((work) => work !== "comments" || !ports.withoutComments);
  const url = new URL(request.url), { context } = ports, releasing = url.pathname === "/api/operator/return/release";
  if (!releasing && url.pathname !== "/api/operator/return") return null;
  insist(request.method === (releasing ? "POST" : "GET") && !url.search, "not_found", 404);
  const session = releasing ? await authenticatedWrite(request, env.DB, context) : await accountSession(request, env.DB, context);
  const controller = (await ports.freshController()).toLowerCase();
  insist(session.wallet.toLowerCase() === controller, "community_owner_required", 403);

  const readEvidence = () => evidence(env).catch((error) => {
    throw error instanceof CommunityError ? error : new CommunityError("community_return_unread", 503);
  });
  const { hold, marker } = await readEvidence();
  if (!hold) {
    insist(!releasing, "community_return_not_held", 409);
    return { held: [], drawings: [] };
  }
  // Finish reading Live setups before checking the drawings and committing
  // any release. A failed lookup must leave the work on hold.
  const lives = await lostLives(env, context.communityId, hold);
  const store = ports.rewards(), drawings = store ? await returnedDrawings(store) : [];
  // After a return Rewards is off until the Wizard has found the owner's approval
  // again. A drawing of the copy cannot be named until then.
  const rewardsOff = !store && await env.DB.withSession("first-primary")
    .prepare("SELECT 1 AS yes FROM reward_programs LIMIT 1").first("yes") === 1;
  if (releasing) {
    const body = await jsonBody(request, 65536), work = offered.find((name) => name === body.work);
    insist(work, "invalid_return_release");
    exact(body, work === "drawings" ? ["work", "offerIds"] : ["work"]);
    insist(work !== "drawings" || !rewardsOff, "community_return_rewards_off", 409);
    // Only the drawings that the owner was shown.
    const offerIds = work === "drawings" ? drawings.map((drawing) => drawing.offerId) : undefined;
    if (offerIds) insist(JSON.stringify(body.offerIds) === JSON.stringify(offerIds), "community_return_drawing_changed", 409);
    // Live, drawings and the request body may have taken time to read.
    const latest = await readEvidence();
    insist(latest.marker === marker && latest.hold?.returnId === hold.returnId &&
      latest.hold.copySha256 === hold.copySha256, "community_return_hold_unconfirmed", 409);
    const at = (ports.now ?? Date.now)();
    // Check the marker and session in the write itself. The first release stays.
    const { meta } = await env.DB.prepare(`INSERT INTO karaoke_state(key,value) SELECT ?,? WHERE EXISTS(
        SELECT 1 FROM community_sessions s JOIN credential_bindings b ON b.binding_id=s.binding_id AND b.account_id=s.account_id
        WHERE s.session_hash=? AND s.csrf_token=? AND s.community_id=? AND s.community_origin=? AND s.expires_at>?
          AND b.namespace='moss' AND b.network=6343 AND b.subject=?)
      AND (SELECT value FROM karaoke_state WHERE key=?) IS ?
      ON CONFLICT(key) DO UPDATE SET value=karaoke_state.value`)
      .bind(key(hold, work), JSON.stringify({ releasedAt: at, accountId: session.account_id, offerIds }),
        session.session_hash, session.csrf_token, context.communityId, context.origin, at, controller, CURRENT_RETURN, marker).run();
    if (!meta.changes) insist(((await currentReturn(env.DB))?.raw ?? null) === marker, "community_return_hold_unconfirmed", 409);
    insist(meta.changes, "session_required", 401);
  }
  const held: HeldWork[] = [];
  for (const work of offered) if (!await released(env.DB, hold, work)) held.push(work);
  const lost = lives.length ? { lostLives: lives } : {}, { copiedAt } = hold;
  const about = { ...(copiedAt && held.includes("comments") && { copiedAt }), ...lost };
  return held.includes("drawings") ? { held, drawings, ...(rewardsOff && { rewardsOff }), ...about } : { held, drawings: [], ...about };
}
