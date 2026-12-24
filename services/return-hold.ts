import { accountSession, authenticatedWrite, type AuthContext } from "../packages/community/accounts.ts";
import { CommunityError, exact, insist, jsonBody, text } from "../packages/community/common.ts";
import { current } from "../packages/rewards/group-slots.ts";
import type { OfferRow, RewardStore } from "../packages/rewards/store.ts";
import type { UpgradeHold } from "./upgrade-hold.ts";

/** A community came back from a copy, and what the lost server did after that
 * copy is not known here. The owner releases each of these on the site. */
export const RETURN_HOLD = "web2-return-hold.json";
export interface ReturnHold {
  schema: "pirate.community-return-hold/1";
  /** Names this return. The releases are in the database, and so in the next
   * copy: there they must not count for the return after this one. */
  copySha256: string;
}
export const HELD_WORK = ["broadcasts", "payouts", "drawings"] as const;
export type HeldWork = (typeof HELD_WORK)[number];
type Held = UpgradeHold & { DB: D1Database };

/** Null only without the file. Anything unreadable throws. */
async function returnHold(env: UpgradeHold): Promise<ReturnHold | null> {
  if (!env.UPGRADE_HOLD) return null;
  const answer = await env.UPGRADE_HOLD.fetch("http://upgrade-hold/" + RETURN_HOLD);
  if (answer.status === 404) return null;
  insist(answer.ok, "community_return_unread", 503);
  const hold = await answer.json<Partial<ReturnHold>>();
  insist(hold.schema === "pirate.community-return-hold/1" && typeof hold.copySha256 === "string" &&
    /^[0-9a-f]{64}$/.test(hold.copySha256), "community_return_unread", 503);
  return hold as ReturnHold;
}
/** They share karaoke_state, so an installed community needs no migration. */
const key = (hold: ReturnHold, work: HeldWork) => `communityReturn:${hold.copySha256}:${work}`;
const released = async (db: D1Database, hold: ReturnHold, work: HeldWork) =>
  await db.withSession("first-primary").prepare("SELECT 1 AS yes FROM karaoke_state WHERE key=?")
    .bind(key(hold, work)).first("yes") === 1;

/** Free only without the file, or with the owner's release for this return. */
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

/** The one drawing that the copy left unfinished. Entries exist from its closing on. */
export interface ReturnedDrawing {
  offerId: string; songKey: string | null; cutoffAt: number | null;
  entries: { accountId: string; wallet: string }[] | null;
}
async function returnedDrawing(store: RewardStore): Promise<ReturnedDrawing | null> {
  const slot = await current(store);
  if (!slot || slot.disposed) return null;
  const row = await store.statement("SELECT * FROM reward_offers WHERE program_id=? AND offer_id=?",
    slot.program_id, slot.offer_id).first<OfferRow>();
  if (row?.state === "settled" || row?.state === "no_prize") return null;
  const terms = row ? null : await store.statement(
    "SELECT terms_json FROM reward_drawing_intents WHERE program_id=? AND offer_id=? AND kind='open'",
    slot.program_id, slot.offer_id).first<string>("terms_json");
  const opened = terms ? JSON.parse(terms) as { songKey: string; cutoffAt: number } : null;
  return {
    offerId: slot.offer_id, songKey: row?.song_key ?? opened?.songKey ?? null, cutoffAt: row?.cutoff_at ?? opened?.cutoffAt ?? null,
    entries: row?.entries_json ? (JSON.parse(row.entries_json) as { accountId: string; wallet: string }[])
      .map(({ accountId, wallet }) => ({ accountId, wallet })) : null,
  };
}

/** GET /api/operator/return, and POST /api/operator/return/release. */
export async function returnReleaseApi(request: Request, env: Held, ports: {
  context: AuthContext;
  /** The owner's wallet, read from the chain for this request. */
  freshController(): Promise<string>;
  /** Null without drawings that this server signs. */
  rewards(): RewardStore | null;
  now?: () => number;
}) {
  const url = new URL(request.url), { context } = ports, releasing = url.pathname === "/api/operator/return/release";
  if (!releasing && url.pathname !== "/api/operator/return") return null;
  insist(request.method === (releasing ? "POST" : "GET") && !url.search, "not_found", 404);
  const session = releasing ? await authenticatedWrite(request, env.DB, context) : await accountSession(request, env.DB, context);
  const controller = (await ports.freshController()).toLowerCase();
  insist(session.wallet.toLowerCase() === controller, "community_owner_required", 403);

  const hold = await returnHold(env).catch(() => { throw new CommunityError("community_return_unread", 503); });
  if (!hold) {
    insist(!releasing, "community_return_not_held", 409);
    return { held: [], drawing: null };
  }
  const store = ports.rewards(), drawing = store ? await returnedDrawing(store) : null;
  if (releasing) {
    const body = await jsonBody(request, 1024), work = HELD_WORK.find((name) => name === body.work);
    insist(work, "invalid_return_release");
    exact(body, work === "drawings" ? ["work", "offerId"] : ["work"]);
    // Only the drawing that the owner was shown.
    const offerId = work !== "drawings" || body.offerId === null ? null : text(body.offerId, 128);
    if (work === "drawings") insist(offerId === (drawing?.offerId ?? null), "community_return_drawing_changed", 409);
    const at = (ports.now ?? Date.now)();
    // The session is checked again after the chain was read. The first release stays.
    const { meta } = await env.DB.prepare(`INSERT INTO karaoke_state(key,value) SELECT ?,? WHERE EXISTS(
        SELECT 1 FROM community_sessions s JOIN credential_bindings b ON b.binding_id=s.binding_id AND b.account_id=s.account_id
        WHERE s.session_hash=? AND s.csrf_token=? AND s.community_id=? AND s.community_origin=? AND s.expires_at>?
          AND b.namespace='moss' AND b.network=6343 AND b.subject=?)
      ON CONFLICT(key) DO UPDATE SET value=karaoke_state.value`)
      .bind(key(hold, work), JSON.stringify({ releasedAt: at, accountId: session.account_id, offerId }),
        session.session_hash, session.csrf_token, context.communityId, context.origin, at, controller).run();
    insist(meta.changes, "session_required", 401);
  }
  const held: HeldWork[] = [];
  for (const work of HELD_WORK) if (!await released(env.DB, hold, work)) held.push(work);
  return { held, drawing: held.includes("drawings") ? drawing : null };
}
