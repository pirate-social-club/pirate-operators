import assert from "node:assert/strict";
import type { Address, Hex } from "viem";
import { fixtureManifest } from "../harness/karaoke-fixture.ts";
import { digest, sign, type Signed, type Ticket } from "../packages/protocol/index.ts";
import { quoteIdOf, rewardScore, verifyKaraokeResult, type KaraokeResultBody,
  type LineOutcome } from "../packages/protocol/payments.ts";
import { songKeyOf, type SongKey } from "../packages/protocol/records.ts";
import { operatorQuote } from "../services/purchases.ts";
import type { Env } from "../services/runtime.ts";
import { D1Store } from "../services/storage.ts";

// Simulate a closed browser. Only signed tickets, quotes and manifests survive
// locally. The service returns signed public results and starts, never media.
export async function offchainFixture(input: {
  db: D1Database; song: SongKey; operator: Address; community: Address; token: Address;
  issuerSeed: Hex; operatorSeed: Hex; opensAt: number; cutoffAt: number;
}) {
  const { db, song, operator, community, token, issuerSeed, operatorSeed, opensAt, cutoffAt } = input;
  const { communityId } = song;
  const songHash = songKeyOf(song);
  const manifest = {
    ...fixtureManifest({ communityId, audio: "", lyrics: "", title: "", artwork: "", original: true }),
    song, songHash,
  };
  const manifestSha256 = digest(manifest);
  const quote = operatorQuote({
    SERVICE_MODE: "internal", OPERATOR_ADDRESS: operator, PAYMENT_CHAIN_ID: "6343",
    PAYMENT_TOKEN: token, QUOTE_VALID_FROM: String(opensAt / 1000 - 3600),
    QUOTE_VALID_UNTIL: String(cutoffAt / 1000 + 3600),
  } as Env);
  const quoteId = quoteIdOf(quote);
  const store = new D1Store(db, opensAt / 1000, "karaoke_state");
  await store.set("manifest:" + manifestSha256, manifest);
  await store.set("quote:" + quoteId, quote);
  const takes = new Map<string, Signed<KaraokeResultBody>>();
  const state = { fault: "", pendingId: "", reads: 0 };
  const binding = {
    async fetch(url: string, init: RequestInit) {
      if (url === "http://service/practice-cleanup") return Response.json({});
      const { ticketId } = JSON.parse(String(init.body));
      const take = takes.get(ticketId);
      assert.ok(take);
      const { startedAt, attemptId } = take.body;
      if (url === "http://service/attempt-start")
        return Response.json(await sign("attempt_start", { ticketId, attemptId, startedAt }, operatorSeed, 6343));
      assert.equal(url, "http://service/result");
      state.reads++;
      if (state.fault === "pending" && ticketId === state.pendingId)
        return Response.json({ error: "result_not_final" }, { status: 409 });
      if (state.fault === "tampered")
        return Response.json({ ...take, body: { ...take.body, endedAt: take.body.endedAt - 1 } });
      return Response.json(take);
    },
  } as unknown as Fetcher;
  async function retain(participant: Address, sequence: number, endedAt: number, assessed = true, duration = 24) {
    const ticketId = digest({ community: communityId, participant, songHash, sequence });
    const startedAt = endedAt - duration;
    const ticket: Ticket = {
      communityId, ticketId, participant, community, operator, quoteId, songHash, manifestSha256,
      issuedAt: startedAt, expiresAt: startedAt + 142, maxDurationMs: 27000,
      maxPaidSegments: manifest.segments.length, mode: "performance", sessionKey: participant,
    };
    await store.set("ticket:" + ticketId, await sign("ticket", ticket, issuerSeed, 6343));
    const lines: LineOutcome[] = manifest.lines.map(({ lineId, lineVersion, startMs }) => {
      const reached = startMs < (duration - 2) * 1000;
      return { lineId, lineVersion, status: !reached ? "unattempted" : assessed ? "assessed" : "silent",
        scoreBps: reached && assessed ? 7500 : null };
    });
    const summary = { scoreBps: assessed ? 7500 : 0, coverageBps: assessed ? 10000 : 0, scoringVersion: 5 };
    const body: KaraokeResultBody = {
      communityId, ticketId, participant, community, quoteId, songHash, manifestSha256,
      serviceMode: "internal", mode: "performance", status: "completed", finality: "final",
      revision: 1, startedAt, lastAudioAt: endedAt - 2, performanceEndedAt: endedAt - 2,
      endedAt, closedAtBlock: 0, attemptId: digest(ticketId), lines, linesHash: digest(lines),
      summary, summaryHash: digest(summary), ...rewardScore(lines),
      billing: [], billingHash: digest([]), paidCount: 0, paidAmount: "0",
    };
    verifyKaraokeResult(body, manifest, quote);
    const take = await sign("result", body, operatorSeed, 6343);
    takes.set(ticketId, take);
    return take;
  }
  return { binding, state, retain };
}
