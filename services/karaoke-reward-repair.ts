import type { Address, Hex } from "viem";
import { bytes32, CommunityError, insist } from "../packages/community/common.ts";
import { digest, verify, type Signed, type Ticket } from "../packages/protocol/index.ts";
import {
  quoteIdOf, validateManifest, type AttemptPastCutoff, type AttemptStart, type KaraokeManifest,
  type KaraokeResultBody, type OperatorQuote,
} from "../packages/protocol/payments.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type { RewardOfferInput } from "../packages/rewards/contracts.ts";
import { MAX_QUALIFIER_RESULTS } from "../packages/rewards/offers.ts";
import { boundResult, pinKaraokeOwner, type KaraokePorts } from "./karaoke-community.ts";
import { privateDispatch } from "./karaoke-private-reconnect.ts";
import { call } from "./service-call.ts";
import { D1Store } from "./storage.ts";

type Ports = Pick<KaraokePorts, "env" | "db" | "config">;
type Window = Pick<RewardOfferInput, "songKey" | "opensAt" | "cutoffAt">;
export interface RepairedKaraokeTake {
  postId: Hex;
  accountId: string;
  result: Signed<KaraokeResultBody>;
}
const unavailable = "reward_karaoke_repair_unavailable";

// Called after installed V5 admission. Discover from the original tickets.
// The public index is a destination, never evidence for admission.
export async function repairKaraokeRewardResults(
  { db, config, env }: Ports, offer: Window,
): Promise<RepairedKaraokeTake[]> {
  const operator = env.KARAOKE_OPERATOR_ADDRESS?.toLowerCase() as Address | undefined;
  const community = env.KARAOKE_COMMUNITY_ADDRESS?.toLowerCase();
  const binding = env.KARAOKE_OPERATOR;
  insist(config.schema === "pirate.community-config/4" && config.chainId === 6343 &&
    env.KARAOKE_SERVICE_MODE === "internal" && env.KARAOKE_PAYMENT_CHAIN_ID === "6343" &&
    env.KARAOKE_SIGNATURE_CHAIN_ID === "6343" && !env.STUDY_RESULTS_V4_CONTRACT &&
    operator && community && binding && typeof binding.fetch === "function", unavailable, 503);
  const songKey = bytes32(offer.songKey);
  const store = new D1Store(db, 0, "karaoke_state");
  const source = { OPERATOR: binding, OPERATOR_ADDRESS: operator, SIGNATURE_CHAIN_ID: "6343" };
  const takes: RepairedKaraokeTake[] = [];
  let cursor: string = "ticket:";
  let seen = 0;
  try {
    // An index row can reveal missing issuer storage, never admit a singer.
    const orphan = await db.prepare(
      `SELECT 1 FROM karaoke_state p WHERE p.key>='publicKaraokeResult:' AND p.key<'publicKaraokeResult;'
         AND lower(json_extract(p.value,'$.result.body.communityId'))=?
         AND lower(json_extract(p.value,'$.result.body.songHash'))=?
         AND json_extract(p.value,'$.result.body.endedAt')*1000>=?
         AND json_extract(p.value,'$.result.body.endedAt')*1000<?
         AND NOT EXISTS (SELECT 1 FROM karaoke_state t
           WHERE t.key='ticket:' || json_extract(p.value,'$.result.body.ticketId')) LIMIT 1`,
    ).bind(config.communityId.toLowerCase(), songKey, offer.opensAt, offer.cutoffAt).first();
    insist(!orphan, unavailable, 503);
    for (;;) {
      const rows = await db.prepare(
        `SELECT key,value FROM karaoke_state WHERE key>? AND key<'ticket;'
           AND lower(json_extract(value,'$.body.communityId'))=?
           AND lower(json_extract(value,'$.body.songHash'))=?
           AND json_extract(value,'$.body.issuedAt')*1000<?
           AND json_extract(value,'$.body.expiresAt')*1000>=?
         ORDER BY key LIMIT 100`,
      ).bind(cursor, config.communityId.toLowerCase(), songKey, offer.cutoffAt, offer.opensAt)
        .all<{key: string; value: string}>();
      for (const row of rows.results) {
        cursor = row.key;
        insist(++seen <= MAX_QUALIFIER_RESULTS, "reward_entry_limit", 409);
        const id = bytes32(row.key.slice(7));
        const envelope = JSON.parse(row.value) as Signed<Ticket>;
        const ticket = await verify(envelope, "ticket", config.publisher, 6343);
        insist(ticket.ticketId === id && ticket.communityId === config.communityId &&
          ticket.operator.toLowerCase() === operator && ticket.community.toLowerCase() === community &&
          ticket.songHash === songKey && ticket.mode === "performance" && ticket.authorizationId === undefined &&
          Number.isSafeInteger(ticket.issuedAt) && Number.isSafeInteger(ticket.expiresAt) &&
          ticket.expiresAt > ticket.issuedAt, unavailable, 503);
        const manifest = await store.get<KaraokeManifest>("manifest:" + ticket.manifestSha256);
        const quote = await store.get<OperatorQuote>("quote:" + ticket.quoteId);
        insist(manifest?.song && digest(manifest) === ticket.manifestSha256 &&
          manifest.songHash === songKey && manifest.song.communityId === config.communityId &&
          manifest.song.chainId === 6343 && manifest.song.posts === config.postsContract &&
          songKeyOf(manifest.song) === songKey && quote && quoteIdOf(quote) === ticket.quoteId &&
          quote.chainId === 6343 && quote.serviceMode === "internal" &&
          quote.operator.toLowerCase() === operator, unavailable, 503);
        validateManifest(manifest, quote.maxSegmentMs);
        const signed = await boundResult(source, store, ticket);
        const ticketHash = digest(envelope);
        const postId = bytes32(manifest.song.postId);
        const key = ["publicKaraokeResult", ticket.participant.toLowerCase(), postId, id].join(":");
        // A failed first delivery cannot start a take without the issuer's proof.
        // Never infer that outcome from missing operator data or an absent marker.
        if (await privateDispatch(store, envelope) === "unexposed") {
          insist(!signed && !(await store.get(key)), unavailable, 503);
          continue;
        }
        const start = await call<Signed<AttemptStart> | { preparedTicketHash: Hex } | null>(
          binding, "/attempt-start", { ticketId: id, ticketHash });
        insist(start, unavailable, 503);
        if ("preparedTicketHash" in start) {
          insist(start.preparedTicketHash === ticketHash && !signed && !(await store.get(key)),
            unavailable, 503);
          continue;
        }
        const attempt = await verify(start, "attempt_start", operator, 6343);
        insist(attempt.ticketId === id && attempt.attemptId === digest(id) &&
          Number.isSafeInteger(attempt.startedAt) && attempt.startedAt >= ticket.issuedAt &&
          attempt.startedAt < ticket.expiresAt, unavailable, 503);
        if (!signed) {
          // An explicit finish can precede song end. Only skip a disjoint
          // interval, using the signed start and the same hard stop as settle().
          insist(Number.isSafeInteger(ticket.maxDurationMs) && ticket.maxDurationMs > 0,
            unavailable, 503);
          const latest = Math.min(ticket.expiresAt,
            attempt.startedAt + Math.ceil(ticket.maxDurationMs / 1000));
          if (attempt.startedAt * 1000 >= offer.cutoffAt || latest * 1000 < offer.opensAt)
            continue;
          // A take still running after the cutoff cannot qualify, and must not
          // hold the drawing open for everyone who finished in time.
          const late = await call<Signed<AttemptPastCutoff>>(
            binding, "/attempt-start", { ticketId: id, ticketHash, cutoffAt: offer.cutoffAt });
          if (late?.kind === "attempt_past_cutoff") {
            const past = await verify(late, "attempt_past_cutoff", operator, 6343);
            insist(past.ticketId === id && past.attemptId === attempt.attemptId &&
              past.startedAt === attempt.startedAt && past.cutoffAt === offer.cutoffAt, unavailable, 503);
            continue;
          }
          throw new CommunityError("reward_karaoke_pending", 409);
        }
        const { kind, body, signer, signature } = signed;
        insist(body.serviceMode === "internal" && body.startedAt === attempt.startedAt &&
          body.closedAtBlock === 0 && body.finality === "final" &&
          Number.isSafeInteger(body.endedAt * 1000), unavailable, 503);
        if (body.status !== "completed" || body.endedAt * 1000 < offer.opensAt ||
          body.endedAt * 1000 >= offer.cutoffAt || body.lastAudioAt === null ||
          !body.lines.some(line => line.status === "assessed")) continue;

        const accountId = await pinKaraokeOwner(db, ticket);
        const result = { kind, body, signer, signature };
        await db.prepare("INSERT OR IGNORE INTO karaoke_state(key,value) VALUES(?,?)")
          .bind(key, JSON.stringify({ postId, result })).run();
        const indexed = await store.get<{postId: Hex; result: Signed<KaraokeResultBody>}>(key);
        // Older responses may carry unsigned display metadata outside the envelope.
        const prior = indexed?.result;
        insist(indexed?.postId === postId && prior && prior.kind === kind &&
          prior.signer === signer && prior.signature === signature && digest(prior.body) === digest(body),
          "reward_karaoke_index_conflict", 409);
        takes.push({ postId, accountId, result });
      }
      if (rows.results.length < 100) return takes;
    }
  } catch (error) {
    if (error instanceof CommunityError && error.status === 409) throw error;
    throw new CommunityError(unavailable, 503);
  }
}
