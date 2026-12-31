// Mounted Web2 login, publication and recovery. As in community-web2-private-study
// and quicknet-karaoke-repair, the chain and operator journal are local, with
// simulated media services. Only interrupt the transport or retained evidence.
import assert from "node:assert/strict";
import test from "node:test";
import { verifyMessage, type Hex } from "viem";
import { accounts, keys } from "../harness/runtime.ts";
import { simulatedAlignment } from "../harness/karaoke-elevenlabs-simulator.ts";
import { alignmentResult } from "../packages/alignment/elevenlabs-response.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { digest, sign, type Signed, type Ticket } from "../packages/protocol/index.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { publicLyricManifest } from "../services/community-public.ts";
import type { WalletState } from "../services/community-purchases.ts";
import { sungWords } from "../harness/karaoke-fixture.ts";
import { songEndMs, type KaraokeManifest, type KaraokeResultBody } from "../packages/protocol/payments.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type { Attempt } from "../services/karaoke-result.ts";
import { reconnectDraw } from "./quicknet-reconnect-draw.ts";
import { karaokeRoute } from "../services/karaoke.ts";
import { admittedKaraokeAdapter } from "../services/karaoke-speech-adapter.ts";
import type { Env } from "../services/runtime.ts";
import { D1Store } from "../services/storage.ts";
import { operatorDatabase } from "./fixtures/publication-app-http.ts";
import { provenMembers } from "./fixtures/proven-members.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { speechRepairFixture } from "./karaoke-admission-repair1-fixture.ts";

async function refused(response: Response) {
  assert.ok(response.status >= 400, "unexpected connection authorization");
  const body = await response.json() as Record<string, unknown>;
  assert.equal("proof" in body, false);
}

test("private Karaoke reconnect requires the original binding and exact prepared ticket", {
  timeout: 180000,
}, t => mounted(t));

import { practicePage, practiceTab } from "./fixtures/member-practice.ts";
const scenarios = {
  named: "a named Karaoke connection belongs to one page and one opening only",
  overlap: "overlapping reload cannot let a delayed first prepare hide operator loss",
  lost: "reload cannot erase an acknowledged performance on an empty operator",
  dispatch: "a dropped first dispatch cannot strand a completed peer after expiry",
  prepared: "an acknowledged ticket without a socket closes empty",
  reservation: "Rewards off recovers a private reservation before owner insertion",
  owner: "Rewards off recovers a private reservation after owner insertion",
  proven: "a proven singer keeps the day's last quarter, by the site's own records and never past the day's limit",
  blocked: "a blocked singer gets no ticket, no reload and no new socket",
  withdrawn: "a take left on a withdrawn song never blocks another song",
} as const;
for (const scenario of Object.keys(scenarios) as (keyof typeof scenarios)[])
  test("39a " + scenarios[scenario], { timeout: 180000 }, t => mounted(t, scenario));

async function mounted(t: import("node:test").TestContext, scenario?: keyof typeof scenarios) {
  const f = await web2FirstSongFixture(scenario === "named" ? { memberOrigins: [practicePage] } : {});
  t.after(f.close);
  const app = f.application, config = app.configuration(), db = app.db;
  const owner = await f.login(), other = await f.login("other");
  const published = await f.publish(owner);
  assert.equal(published.job.phase, "published");
  const { post, proof } = await f.assertPublicSong(published);
  const postId = post.manifest.postId;
  const lyrics = await publicLyricManifest(
    (proof as {post: Parameters<typeof publicLyricManifest>[0]}).post,
    communityIpfsTransport(app.deployment),
  );
  assert.ok(lyrics);
  const align = (song: string, from: NonNullable<typeof lyrics>) => db.prepare(
    "INSERT INTO song_alignments(operation_id,community_id,post_id,lyrics_revision,grant_hash,request_hash,request_json,state,result_json) VALUES(?,?,?,1,?,?,'{}','complete',?)",
  ).bind("fixture:" + song, config.communityId, song, hashText("grant"), hashText("request"),
    JSON.stringify(alignmentResult(simulatedAlignment(from.sourceText, {
      mode: "characters", startMs: 1500, charMs: 50, spaceMs: 30, lineGapMs: 300,
    }), from, 120000))).run();
  await align(postId, lyrics);

  const now = Math.floor(Date.now() / 1000);
  const journal = operatorDatabase(":memory:", now);
  t.after(journal.close);
  const budget = speechRepairFixture({ communityId: config.communityId,
    ...(scenario === "proven" && { dailyUnits: 8, websiteStudyReservedUnits: 1, telegramTrialUnits: 0 }) });
  t.after(budget.close);
  const profile = {
    schema: "pirate.study-private-runtime/5", version: 5, chainId: 6343,
    communityId: config.communityId, sourceChainId: 6343, contract: config.postsContract,
    releaseHash: hashText("offline release"), speechPolicyHash: hashJson(budget.policy),
  };
  const operator = {
    SERVICE_MODE: "internal", SIGNATURE_CHAIN_ID: "6343", PAYMENT_CHAIN_ID: "6343",
    COMMUNITY_ID: config.communityId, COMMUNITY_ADDRESS: config.publisher,
    PAYMENT_TOKEN: accounts[0].address, PAYMENTS_CONTRACT: config.operatorPayments,
    QUOTE_VALID_FROM: String(now - 3600), QUOTE_VALID_UNTIL: String(now + 3600),
    OPERATOR_ADDRESS: accounts[2].address, ISSUER: config.publisher, PRIVATE_KEY: keys[2],
  } as Env;
  const paused = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let active = journal.store;
  let sockets = 0;
  let fault = "", dispatches = 0, committed = 0;
  let afterPrepare: (() => Promise<void>) | undefined;
  Object.assign(app.env, budget.env, {
    COMMUNITY_PRIVATE_PRACTICE_PROFILE_JSON: JSON.stringify({
      schema: "pirate.community-private-practice/1", communityId: config.communityId,
      installationId: app.deployment.directoryProfile.installationId,
      deploymentDigest: hashJson(app.deployment),
      activities: { study: null, dance: null, karaoke: { kind: "private-v5", profileHash: hashJson(profile) } },
    }),
    STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile),
    KARAOKE_SERVICE_MODE: "internal", KARAOKE_OPERATOR_ADDRESS: operator.OPERATOR_ADDRESS,
    KARAOKE_OPERATOR_ORIGIN: "https://operator.invalid", KARAOKE_COMMUNITY_ADDRESS: config.publisher,
    KARAOKE_SIGNER_PRIVATE_KEY: app.env.COMMUNITY_PUBLISHER_PRIVATE_KEY,
    KARAOKE_PAYMENT_CHAIN_ID: "6343", KARAOKE_SIGNATURE_CHAIN_ID: "6343",
    KARAOKE_PAYMENT_TOKEN: operator.PAYMENT_TOKEN, KARAOKE_RPC_URL: "https://offline.invalid",
    KARAOKE_OPERATOR: {
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const request = new Request(input, init), path = new URL(request.url).pathname;
        if (path === "/attempt" && scenario === "named") {
          sockets++;
          assert.match(new URL(request.url).searchParams.get("proof")!, /^0x[a-f0-9]{130}$/);
          assert.equal(request.headers.has("authorization"), false);
          return new Response("simulated scoring peer");
        }
        if (path === "/prepare") {
          dispatches++;
          if (scenario === "overlap" && dispatches === 1) {
            // Hold the creating POST after issuer persistence, before choosing the journal.
            assert.notEqual((await request.clone().json() as {existingOnly?: boolean}).existingOnly, true);
            paused.resolve();
            await release.promise;
          }
          if (fault === "before") throw Error("interrupted_dispatch");
        }
        let reply: Response | null;
        try {
          reply = await karaokeRoute(request, operator, active, {} as DurableObjectState);
        } catch (error) {
          return Response.json({ error: (error as Error).message }, { status: 409 });
        }
        assert.ok(reply);
        if (path === "/prepare" && reply.ok) {
          committed++;
          await afterPrepare?.();
          if (fault === "after") throw Error("lost_reply");
          if (fault === "refused") return Response.json({ prepared: false });
        }
        if (path === "/attempt-start" && fault === "wrong")
          return Response.json({ preparedTicketHash: digest("another envelope") });
        if (path === "/attempt-start" && fault === "empty") return Response.json(null);
        return reply;
      },
    },
  });
  const store = new D1Store(db, now, "karaoke_state");
  if (scenario) {
    const singer = (actor: typeof owner) => {
      const wallet = actor.session.mossAddress.toLowerCase();
      return {
        wallet, held: () => store.get<WalletState>("wallet:" + wallet),
        create: (song: string = postId) => actor.write("/api/karaoke/tickets", "POST", JSON.stringify({ postId: song }),
          { "content-type": "application/json", "x-study-account": wallet }),
        reload: () => app.fetch("/api/karaoke/attempt?postId=" + postId,
          { headers: { cookie: actor.cookie, "x-study-account": wallet } }),
      };
    };
    const first = singer(owner), second = singer(other);
    if (scenario === "named") {
      const tab = await practiceTab(app, owner);
      const issued = await tab("karaoke/tickets", { postId });
      assert.equal(issued.status, 200, await issued.clone().text());
      const { ticket, proof } = await issued.json() as { ticket: Signed<Ticket>; proof: string };
      assert.match(proof, /^[a-f0-9]{64}$/);
      const open = (origin: string, opening = proof) => app.fetch("/attempt?ticketId=" + ticket.body.ticketId + "&proof=" + opening,
        { headers: { origin, upgrade: "websocket" } });
      await refused(await open("https://different.eth"));
      assert.equal(sockets, 0);
      // The same opening under the nearest keys of no ticket: never consumed, never a second entry.
      const key = "namedSocket:" + ticket.body.ticketId, near = [key + "0:tab", key + ";"];
      for (const outside of near)
        assert.equal((await db.prepare("INSERT INTO karaoke_state(key,value) SELECT ?,value FROM karaoke_state WHERE key>=? AND key<?")
          .bind(outside, key + ":", key + ";").run()).meta.changes, 1);
      assert.equal(await (await open(practicePage)).text(), "simulated scoring peer");
      await refused(await open(practicePage));
      assert.equal(sockets, 1);
      const left = await db.prepare("SELECT key FROM karaoke_state WHERE key>=? AND key<? ORDER BY key")
        .bind("namedSocket:", "namedSocket;").all<{ key: string }>();
      assert.deepEqual(left.results.map((row) => row.key), near);
      const renewed = await tab("karaoke/attempt?postId=" + postId);
      assert.equal(renewed.status, 200, await renewed.clone().text());
      const next = await renewed.json() as { proof: string; ticket: Signed<Ticket> };
      assert.equal(next.ticket.body.ticketId, ticket.body.ticketId);
      assert.notEqual(next.proof, proof);
      await db.prepare("DELETE FROM community_sessions WHERE community_origin LIKE 'named-member:%'").run();
      await refused(await open(practicePage, next.proof));
      assert.equal(sockets, 1);
      return;
    }
    if (scenario === "proven") {
      const proofs = await provenMembers(db, config.communityId);
      const account = async (wallet: string) => (await db.prepare(
        "SELECT account_id FROM credential_bindings WHERE subject=?").bind(wallet).first<string>("account_id"))!;
      const socket = { accept() {}, send() {}, close() {}, addEventListener() {} };
      // One start of the open take at the speech provider, from what the operator has.
      const sing = async (person: typeof first) => {
        const { ticketId } = (await person.held())!.open!;
        return admittedKaraokeAdapter({ env: budget.env, store: journal.store, ticketId, member: person.wallet,
          learnerGeneration: 1, apiKey: "fixture-key", admissionRequired: true, connect: async () => socket,
        }).start({ sessionId: ticketId, attemptId: digest(ticketId), initialSequence: 0, onMessage: async () => {} })
          .then(() => "heard", (error: Error) => error.message);
      };
      const again = async (person: typeof first) => {
        const reply = await person.reload();
        assert.equal(reply.status, 200, await reply.clone().text());
      };
      const spent = "speech_budget_exhausted";
      await proofs.join(await account(first.wallet));
      for (const person of [first, second]) {
        const created = await person.create();
        assert.equal(created.status, 200, await created.clone().text());
      }
      // Six of the day's eight are for everybody. Study has used them.
      for (let i = 0; i < 6; i++)
        budget.admission.reserve({ communityId: config.communityId, keyGeneration: budget.policy.keyGeneration,
          channel: "website-study", requestId: `study-${i}`, payloadDigest: digest("study"), units: 1 }, true);
      assert.equal(await sing(second), spent);
      assert.equal(await sing(first), "heard");

      // The singer holds the ticket. Nothing they can add to it makes them proven.
      const { ticketId, manifestSha256 } = (await second.held())!.open!;
      const ticket = journal.store.get<Signed<Ticket>>("ticket:" + ticketId)!;
      const manifest = journal.store.get<KaraokeManifest>("manifest:" + manifestSha256)!;
      const other = (await first.held())!.open!.ticketId, issuer = app.env.COMMUNITY_PUBLISHER_PRIVATE_KEY as Hex;
      const own = await sign("karaoke_singer_proven", { ticketId }, keys[5], 6343);
      for (const provenSinger of [true, own, { ...own, signer: ticket.signer },
        await sign("karaoke_singer_proven", { ticketId: other }, issuer, 6343), { ...ticket }]) {
        await karaokeRoute(new Request("http://service/prepare", { method: "POST",
          body: JSON.stringify({ ticket, manifest, provenSinger }) }), operator, journal.store, {} as DurableObjectState)
          .catch(() => undefined);
        assert.equal(await sing(second), spent);
      }

      // The next opening of the page brings what the records say then.
      await proofs.end(await account(first.wallet));
      await again(first);
      assert.equal(await sing(first), spent);
      await proofs.join(await account(second.wallet));
      await again(second);
      assert.equal(await sing(second), "heard");
      // Eight are used, and a proof adds none.
      assert.equal(await sing(second), spent);
      return;
    }
    if (scenario === "blocked") {
      const controller = await f.login("controller"),
        block = async (blocked: boolean) => {
          const { authorId } = other.session as typeof other.session & { authorId: string };
          const answer = await controller.write("/api/profile/operator/block/" + authorId, "POST",
            JSON.stringify({ blocked }), { "content-type": "application/json" });
          assert.equal(answer.status, 200, await answer.clone().text());
        };
      assert.equal((await second.create()).status, 200);
      const { ticketId } = (await second.held())!.open!;
      // The proof is wrong on purpose: what the operator says shows that it was asked.
      const connect = async () => {
        const answer = await app.fetch(`/attempt?ticketId=${ticketId}&proof=0x${"1".repeat(130)}`,
          { headers: { upgrade: "websocket" } });
        return [answer.status, (await answer.json() as { error: string }).error];
      };
      const open = await connect();
      assert.equal(open[0], 409);
      await block(true);
      // As for an old ticket: its id is public, and nobody else learns of the block.
      assert.deepEqual(await connect(), [400, "expired_ticket"]);
      for (const answer of [await second.create(), await second.reload()])
        assert.deepEqual([answer.status, await answer.json()], [403, { error: "account_blocked" }]);
      await block(false);
      assert.deepEqual(await connect(), open);
      assert.equal((await second.reload()).status, 200);
      return;
    }
    if (scenario === "withdrawn") {
      operator.HISTORY_RETENTION_DAYS = "30"; // The operator needs it to close a take.
      await f.publish(owner);
      const feed = await (await app.fetch("/api/feed")).json() as { posts: { manifest: { postId: string } }[] };
      const next = feed.posts.map(({ manifest }) => manifest.postId).find(id => id !== postId);
      assert.ok(next);
      const receipt = await (await app.fetch(`/api/public/posts/${next}/proof`)).json() as
        { post: Parameters<typeof publicLyricManifest>[0] };
      const nextLyrics = await publicLyricManifest(receipt.post, communityIpfsTransport(app.deployment));
      assert.ok(nextLyrics);
      await align(next, nextLyrics);
      const operatorAccount = await f.login("controller"), third = singer(operatorAccount);
      const singers = [first, second, third];
      for (const person of singers) {
        const started = await person.create();
        assert.equal(started.status, 200, await started.clone().text());
      }
      const left = await Promise.all(singers.map(async person => (await person.held())!.open!));
      // An unfinished take on a song that is still here keeps its ticket.
      const early = await first.create(next);
      assert.deepEqual([early.status, (await early.json() as { error: string }).error], [409, "open_ticket_exists"]);

      const withdrawn = await operatorAccount.write(`/api/operator/songs/${postId}/withdraw`, "POST", "{}",
        { "content-type": "application/json" });
      assert.equal(withdrawn.status, 200, await withdrawn.clone().text());
      const singsNext = async (person: typeof first) => {
        const started = await person.create(next);
        assert.equal(started.status, 200, await started.clone().text());
        const { ticket } = await started.json() as { ticket: Signed<Ticket> };
        const held = await person.held();
        assert.equal(held?.open?.ticketId, ticket.body.ticketId);
        assert.equal(held.sequence, 2);
      };
      // Withdrawn alone is enough, before the ticket expires.
      await singsNext(second);

      // The third singer's take ended with a result that nobody has read.
      const { ticketId, issuedAt, manifestSha256 } = left[2]!;
      const manifest = journal.store.get<KaraokeManifest>("manifest:" + manifestSha256)!;
      const ms = songEndMs(manifest), lastAudioAt = issuedAt + Math.ceil(ms / 1000);
      journal.store.set("attempt:" + ticketId, { ticketId, attemptId: digest(ticketId), startedAt: issuedAt,
        connected: false, disconnectedAt: lastAudioAt, lastAudioAt, failedLineIds: [],
        ended: null, closing: null, finalized: false, generation: 1 } satisfies Attempt);
      journal.store.set("words:" + ticketId, sungWords(manifest));
      journal.store.set("audioRelay:" + ticketId, { resolvedThroughMs: ms, failedLineIds: [] });

      const expiry = Math.max(...left.map(open => open.expiresAt));
      journal.store.set("clock", expiry);
      const clock = t.mock.method(Date, "now", () => expiry * 1000);
      try {
        await singsNext(first);
        await singsNext(third);
      } finally { clock.mock.restore(); }
      // The first never sang, so has no result. The third's is kept where the
      // withdrawn song's own page looks.
      const kept = await store.entries("publicKaraokeResult:");
      assert.deepEqual(kept.map(({ key }) => key), [`publicKaraokeResult:${third.wallet}:${postId}:${ticketId}`]);
      const { result } = kept[0]!.value as { result: Signed<KaraokeResultBody> };
      assert.deepEqual([result.body.ticketId, result.body.status], [ticketId, "completed"]);
      assert.equal(await store.get(`lastTicket:${third.wallet}:${postId}`), ticketId);
      return;
    }
    if (scenario === "reservation" || scenario === "owner") {
      assert.equal(app.env.REWARDS_PROFILE_JSON, undefined);
      // Cut transport to durable storage at the two existing commit boundaries.
      // The second learner stays away until expiry. Neither uses a retry POST.
      const insert = D1Store.prototype.insertIfAbsent;
      for (const person of [first, second]) {
        let interrupted = false;
        const hook = t.mock.method(D1Store.prototype, "insertIfAbsent",
          async function(this: D1Store, key: string, value: unknown) {
            if (this.table !== "karaoke_state" || !key.startsWith("karaokeTicketOwner:"))
              return insert.call(this, key, value);
            if (scenario === "owner") await insert.call(this, key, value);
            interrupted = true;
            throw Error("interrupted_before_signed_ticket");
          });
        try { await refused(await person.create()); } finally { hook.mock.restore(); }
        assert.equal(interrupted, true);
        const held = await person.held();
        assert.ok(held?.open);
        assert.equal(held.sequence, 1);
        assert.equal(await store.get("ticket:" + held.open.ticketId), undefined);
      }
      assert.equal(dispatches, 0);
      const original = await first.held(), expired = await second.held();
      assert.ok(original?.open && expired?.open);
      const open = original.open;
      const response = await first.reload();
      assert.equal(response.status, 200, await response.clone().text());
      const view = await response.json() as {state: string; ticket: Signed<Ticket>; proof: Hex};
      assert.equal(view.state, "open");
      assert.equal(view.ticket.body.ticketId, open.ticketId);
      assert.equal(view.ticket.body.sessionKey, open.sessionKey);
      assert.equal(view.ticket.body.quoteId, open.quoteId);
      assert.equal(view.ticket.body.manifestSha256, open.manifestSha256);
      assert.equal(view.ticket.body.authorizationId, undefined);
      assert.equal(await verifyMessage({ address: open.sessionKey,
        message: "connect:" + open.ticketId, signature: view.proof }), true);
      assert.deepEqual(await first.held(), original);
      const calls = dispatches;
      const expiry = expired.open.expiresAt;
      journal.store.set("clock", expiry);
      const clock = t.mock.method(Date, "now", () => expiry * 1000);
      try {
        const done = await second.reload();
        assert.equal(done.status, 200, await done.clone().text());
        assert.deepEqual(await done.json(), { state: "none" });
        const after = await second.held();
        assert.equal(after?.sequence, expired.sequence);
        assert.equal(after?.open, null);
        assert.equal(dispatches, calls);
      } finally { clock.mock.restore(); }
      return;
    }

    // Attach the local draw before either mounted ticket is requested.
    const cutoff = now + 90;
    const draw = await reconnectDraw({ db, config, env: app.env },
      songKeyOf({ chainId: 6343, communityId: config.communityId, posts: config.postsContract, postId: postId as Hex }),
      cutoff * 1000);
    if (scenario === "dispatch") {
      fault = "before";
      await refused(await first.create());
      assert.equal(dispatches, 1);
      assert.equal(committed, 0);
      const lost = await first.held();
      assert.ok(lost?.open);
      assert.equal(journal.store.get("ticket:" + lost.open.ticketId), undefined);
      fault = "";
      // No GET or second POST for this learner, even after the operator is healthy.
    }
    const initial = second.create();
    let delayed: Promise<Response> | undefined;
    const issue = async () => {
      if (scenario !== "overlap") return initial;
      t.after(async () => { release.resolve(); await initial; });
      assert.equal(await Promise.race([paused.promise, initial]), undefined, "POST missed the prepare barrier");
      const held = await second.held();
      assert.ok(held?.open);
      assert.ok(await store.get("ticket:" + held.open.ticketId));
      assert.equal(committed, 0);
      const reload = second.reload();
      // A serialized GET may wait behind POST. Bound that wait so both can finish.
      const wait = Promise.withResolvers<undefined>();
      const timer = setTimeout(() => wait.resolve(undefined), 5000);
      const early = await Promise.race([reload, wait.promise]).finally(() => clearTimeout(timer));
      if (early?.ok) {
        delayed = initial;
        return early;
      }
      release.resolve();
      const resumed = early ?? await reload;
      if (!resumed.ok) {
        assert.ok([409, 423, 429, 503].includes(resumed.status));
        await refused(resumed);
      } else {
        const view = await resumed.json() as {ticket: Signed<Ticket>};
        assert.equal(view.ticket.body.ticketId, held.open.ticketId);
      }
      return initial;
    };
    const issued = await issue();
    assert.equal(issued.status, 200, await issued.clone().text());
    const { ticket, proof: connection } = await issued.json() as { ticket: Signed<Ticket>; proof: Hex };
    if (scenario === "overlap") {
      assert.equal(ticket.body.ticketId, (await second.held())?.open?.ticketId);
      assert.equal(await verifyMessage({ address: ticket.body.sessionKey,
        message: "connect:" + ticket.body.ticketId, signature: connection }), true);
    }
    const { ticketId, issuedAt, expiresAt, manifestSha256 } = ticket.body;
    assert.deepEqual(journal.store.get("ticket:" + ticketId), ticket);
    assert.ok(cutoff < expiresAt);
    if (scenario === "prepared") {
      journal.store.set("clock", cutoff);
      assert.deepEqual(await draw.close(cutoff * 1000), []);
      return;
    }

    // Finish in the real operator journal. No learner GET or public index write.
    operator.HISTORY_RETENTION_DAYS = "30";
    const manifest = journal.store.get<KaraokeManifest>("manifest:" + manifestSha256)!;
    const ms = songEndMs(manifest), lastAudioAt = issuedAt + Math.ceil(ms / 1000);
    const attempt: Attempt = { ticketId, attemptId: digest(ticketId), startedAt: issuedAt,
      connected: false, disconnectedAt: lastAudioAt, lastAudioAt, failedLineIds: [],
      ended: null, closing: null, finalized: false, generation: 1 };
    journal.store.set("attempt:" + ticketId, attempt);
    journal.store.set("words:" + ticketId, sungWords(manifest));
    journal.store.set("audioRelay:" + ticketId, { resolvedThroughMs: ms, failedLineIds: [] });
    journal.store.set("clock", cutoff);
    const result = await karaokeRoute(new Request("http://service/result", { method: "POST",
      body: JSON.stringify({ ticketId }) }), operator, journal.store, {} as DurableObjectState);
    assert.ok(result?.ok);
    const take = await result.json() as Signed<KaraokeResultBody>;
    assert.equal(take.body.status, "completed");
    assert.ok(take.body.endedAt < cutoff && take.body.lines.some(line => line.status === "assessed"));
    assert.deepEqual(await store.entries("publicKaraokeResult:"), []);
    if (scenario === "lost" || scenario === "overlap") {
      const held = await second.held();
      assert.ok(held?.open);
      const blank = operatorDatabase(":memory:", cutoff);
      t.after(blank.close);
      active = blank.store;
      // If GET exposed the proof, only now deliver the stale POST. A refusal
      // after writing is insufficient: close must still see missing history.
      if (delayed) release.resolve();
      const response = await (delayed ?? second.reload());
      draw.atCutoff();
      await draw.blocked();
      await refused(response);
      assert.equal(blank.store.get("ticket:" + ticketId), undefined);
      assert.deepEqual(await second.held(), held);
      assert.deepEqual(await store.entries("publicKaraokeResult:"), []);
      active = journal.store;
    }
    // For the dropped dispatch even the absent learner's ticket has expired.
    const closeAt = scenario === "dispatch" ? expiresAt + 1 : cutoff + 1;
    journal.store.set("clock", closeAt);
    assert.deepEqual(await draw.close(closeAt * 1000), [second.wallet]);
    const rows = await store.entries("publicKaraokeResult:");
    assert.equal(rows.length, 1);
    assert.equal((rows[0].value as { result: Signed<KaraokeResultBody> }).result.signature, take.signature);
    return;
  }
  for (const [loss, actor] of [["before", owner], ["after", other]] as const) {
    const wallet = actor.session.mossAddress.toLowerCase();
    const create = (session = actor) => session.write("/api/karaoke/tickets", "POST",
      JSON.stringify({ postId }), { "content-type": "application/json", "x-study-account": wallet });
    const reload = (session = actor) => app.fetch("/api/karaoke/attempt?postId=" + postId,
      { headers: { cookie: session.cookie, "x-study-account": wallet } });
    fault = loss;
    const writes = committed, calls = dispatches;
    await refused(await create());
    assert.equal(dispatches, calls + 1);
    assert.equal(committed, writes + Number(loss === "after"));
    const state = await store.get<WalletState>("wallet:" + wallet);
    assert.ok(state?.open);
    assert.equal(state.sequence, 1);
    const id = state.open.ticketId, key = "ticket:" + id, marker = "karaokeTicketOwner:" + id;
    const original = await store.get<Signed<Ticket>>(key);
    assert.ok(original);
    assert.equal(original.body.authorizationId, undefined);
    assert.deepEqual(journal.store.get(key), loss === "after" ? original : undefined);
    const binding = await db.prepare("SELECT binding_id,account_id FROM credential_bindings WHERE subject=?")
      .bind(wallet).first<{binding_id:string; account_id:string}>();
    assert.ok(binding);
    const retained = { accountId: binding.account_id, bindingId: binding.binding_id,
      wallet, ticketHash: digest(original.body) };
    assert.deepEqual(await store.get(marker), retained);
    await refused(await reload());
    fault = "";
    const response = await reload();
    assert.equal(response.status, 200, await response.clone().text());
    const view = await response.json() as {state:string; ticket:Signed<Ticket>; proof:Hex};
    assert.equal(view.state, "open");
    assert.deepEqual(view.ticket, original);
    assert.deepEqual(journal.store.get(key), original);
    assert.equal(await verifyMessage({ address: original.body.sessionKey,
      message: "connect:" + id, signature: view.proof }), true);
    assert.equal((await create()).status, 200);
    assert.deepEqual(await store.get("wallet:" + wallet), state);
    for (fault of ["refused", "empty", "wrong"]) {
      await refused(await reload());
      await refused(await create());
    }
    fault = "";
    const swapped = { ...original, signature: "0x00" };
    await store.set(key, swapped);
    await refused(await reload());
    await refused(await create());
    assert.deepEqual(await store.get(key), swapped);
    await store.set(key, original);
    await store.delete(marker);
    await refused(await reload());
    await refused(await create());
    assert.equal(await store.get(marker), undefined);
    await store.set(marker, retained);
    afterPrepare = async () => { await store.set(marker, { ...retained, bindingId: "different" }); };
    await refused(await reload());
    afterPrepare = undefined;
    await store.set(marker, retained);
    // A real new login for this wallet succeeds. Its replacement binding was
    // created in the issuance second, so a timestamp alone cannot detect it.
    const replacement = crypto.randomUUID();
    await db.prepare("UPDATE credential_bindings SET subject=? WHERE binding_id=?")
      .bind(hashText("displaced:" + wallet).slice(0, 42), binding.binding_id).run();
    await db.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,?)")
      .bind(replacement, binding.account_id, wallet, original.body.issuedAt * 1000).run();
    const fresh = await f.login(loss === "before" ? "owner" : "other");
    const before = dispatches;
    await refused(await reload(fresh));
    await refused(await create(fresh));
    assert.equal(dispatches, before);
    assert.deepEqual(await store.get(marker), retained);
    assert.deepEqual(await store.get("wallet:" + wallet), state);
  }
}
