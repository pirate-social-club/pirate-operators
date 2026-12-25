import { speechRepairFixture } from "./karaoke-admission-repair1-fixture.ts";
import { requirePrivateKaraoke } from "../services/community-private-practice.ts";
import { karaokeResultsV4 } from "../services/karaoke-community.ts";
import { web2DirectoryFixture } from "./fixtures/web2-directory.ts";
import { operatorDatabase } from "./fixtures/publication-app-http.ts";
import { validateWeb2Configuration } from "../packages/community/web2-config-manifest.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import type { Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { MemoryD1 } from "./learning-public-results-memory-fixture.ts";
import { fixtureManifest, sungWords } from "../harness/karaoke-fixture.ts";
import { digest, sign, verify, type Signed } from "../packages/protocol/index.ts";
import {
  quoteIdOf, type AttemptStart, type KaraokeManifest,
  type KaraokeResultBody,
} from "../packages/protocol/payments.ts";
import { songKeyOf, type SongKey } from "../packages/protocol/records.ts";
import { ensureTicket, trustedQuote } from "../services/community-purchases.ts";
import { installedEvidence } from "./quicknet-installed-evidence.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";
import { groupAnchors } from "../packages/rewards/group-anchors.ts";
import { RewardOffers } from "../packages/rewards/offers.ts";
import { RewardPayments } from "../packages/rewards/payments.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import { groupTerms } from "../packages/rewards/quicknet.ts";
import { quicknetKaraokeClosure } from "../services/web2-song-rewards.ts";
import { karaokeRoute, onClose, onMessage } from "../services/karaoke.ts";
import type { Attempt } from "../services/karaoke-result.ts";
import type { Env } from "../services/runtime.ts";
import { call } from "../services/service-call.ts";
import { D1Store } from "../services/storage.ts";

import { repairKaraokeRewardResults, type RepairedKaraokeTake } from "../services/karaoke-reward-repair.ts";
import { readPublicKaraokeResults } from "../services/learning-public-readback.ts";

type Take = Signed<KaraokeResultBody>;

test("6343 repairs the signed public Karaoke index without the browser", async t => {
  const f = await offline(t);
  const { ports, offer, state, ticket, retained, id, start } = f;
  const recover = () => repairKaraokeRewardResults(ports, offer);
  const view = () => readPublicKaraokeResults({
    db: ports.db, communityId: ports.config.communityId,
    operatorAddress: ports.env.KARAOKE_OPERATOR_ADDRESS, signatureChainId: 6343,
  });
  assert.equal(ticket.body.authorizationId, undefined);
  assert.deepEqual((await view()).items, []);
  await assert.rejects(recover(), /reward_karaoke_pending/);
  assert.equal(f.result(), undefined);
  state.now = start + 61;
  state.fault = "lost";
  await assert.rejects(recover(), /reward_karaoke_repair_unavailable/);
  const signed = f.result()!;
  assert.equal(signed.body.endedAt, start + 24);
  assert.equal(signed.body.closedAtBlock, 0);
  assert.equal(state.writes, 1);
  for (const fault of ["changed", "other-domain", "other-ticket", "missing-start"]) {
    state.fault = fault;
    await assert.rejects(recover(), /reward_karaoke/);
  }
  state.fault = "abandoned";
  assert.deepEqual(await recover(), []);
  state.fault = "";
  assert.deepEqual(await repairKaraokeRewardResults(ports,
    { ...offer, cutoffAt: signed.body.endedAt * 1000 }), []);
  assert.deepEqual(await repairKaraokeRewardResults(ports,
    { ...offer, songKey: digest("different song") }), []);
  await assert.rejects(repairKaraokeRewardResults({
    ...ports, config: { ...ports.config, publisher: ticket.body.participant },
  }, offer), /reward_karaoke/);
  for (const key of ["manifest:" + ticket.body.manifestSha256, "quote:" + ticket.body.quoteId]) {
    const prior = await retained().get(key);
    await retained().delete(key);
    await assert.rejects(recover(), /reward_karaoke/);
    await retained().set(key, prior);
  }
  assert.deepEqual((await view()).items, []);
  // A forged index entry is never trusted or overwritten on a conflict.
  const index = "publicKaraokeResult:" + ticket.body.participant + ":" + f.postId + ":" + id;
  const forged = { postId: f.postId, result: { ...signed, body: { ...signed.body, endedAt: start } } };
  await retained().set(index, forged);
  await assert.rejects(recover(), /reward_karaoke_index_conflict/);
  assert.deepEqual(await retained().get(index), forged);
  await retained().delete(index);
  const expected = [{ accountId: "learner_01", postId: f.postId, result: signed }];
  const [a, b] = await Promise.all([recover(), recover()]);
  assert.deepEqual(a, expected);
  assert.deepEqual(b, expected);
  assert.deepEqual(await retained().get(index), { postId: f.postId, result: signed });
  assert.equal(state.writes, 1);
  const items = (await view()).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].signature, signed.signature);
  assert.equal(items[0].ticketId, id);
  assert.equal(items[0].endedAt, start + 24);
  assert.doesNotMatch(JSON.stringify(items), /recognizedWords|audioRelay|accountId|billing|lyrics|history:/);
  state.fault = "replacement";
  await assert.rejects(recover(), /reward_karaoke_index_conflict/);
  state.fault = "lost";
  await assert.rejects(recover(), /reward_karaoke_repair_unavailable/);
  state.fault = "";
  await retained().delete(index);
  assert.deepEqual(await recover(), expected);
  f.rebind();
  await assert.rejects(recover(), /reward_karaoke_binding/);
  assert.equal((await view()).items.length, 1);
  t.diagnostic("One canonical signed public result after lost response, concurrent retry and index repair.");
});

test("6343 ignores an unstarted ticket and a browser-only index", async t => {
  const f = await offline(t);
  f.unstart();
  await f.retained().set("publicKaraokeResult:untrusted", { postId: f.postId, result: { score: 10000 } });
  assert.deepEqual(await repairKaraokeRewardResults(f.ports, f.offer), []);
  assert.equal(f.state.writes, 0);
  assert.equal(f.result(), undefined);
});

// Real issuer and operator routes over the offline private V5 completion fixture.
// Only capture state, the clock, service transport and injected faults are simulated.
type Mode = "ordinary" | "early" | "singing" | "dropped" | "unresolved" | "late";
async function offline(t: import("node:test").TestContext, mode: Mode = "ordinary") {
  const memory = new MemoryD1();
  t.after(() => memory.close());
  for (const file of ["0001_setup.sql", "0002_first_song.sql", "0008_karaoke.sql",
    "0011_manual_rewards.sql", "0014_reward_closure_snapshots.sql",
    "0024_reward_claim_expiry.sql", "0030_quicknet.sql"])
    memory.sqlite.exec(readFileSync(new URL(
      "../apps/community-wizard/infra/migrations/" + file, import.meta.url), "utf8"));
  const db = memory.db;
  // Lab-only transient signers. No signer input, environment or filesystem lookup.
  const issuerSeed = generatePrivateKey(), operatorSeed = generatePrivateKey();
  const issuer = privateKeyToAccount(issuerSeed).address;
  const operator = privateKeyToAccount(operatorSeed).address;
  const address = (n: number): Address => `0x${String(n).repeat(40)}`;
  const directory = await web2DirectoryFixture(1, "", undefined, {
    chainId: 6343, controller: address(7), publisher: issuer.toLowerCase() as Address,
  });
  const config = validateWeb2Configuration({
    ...directory.config, configurationRevision: 2, learningRecords: address(5),
  }, directory.profile);
  const { communityId } = config;
  assert.equal(config.chainId, 6343);
  assert.equal(config.publisher, issuer.toLowerCase());
  const journal = speechRepairFixture({ communityId });
  t.after(() => journal.close());
  // Ten seconds before the cutoff in the installed 6343 receipt vector.
  const start = mode === "ordinary" ? journal.store.now() : 1797603467;
  const state = { now: start, fault: "", writes: 0, resultReads: 0 };
  const database = operatorDatabase(":memory:", start);
  t.after(() => database.close());
  const { store } = database;
  const empty = operatorDatabase(":memory:", start);
  t.after(() => empty.close());
  const session = privateKeyToAccount(generatePrivateKey());
  store.now = () => state.now;
  const write = store.set.bind(store);
  store.set = (key, value) => {
    if (key.startsWith("attemptStart:") && state.fault === "interrupt-start")
      throw Error("start_write_interrupted");
    if (key.startsWith("result:")) state.writes++;
    write(key, value);
  };
  const community = address(8), participant = address(2);
  const song: SongKey = { chainId: config.chainId, communityId,
    posts: config.postsContract, postId: digest("post") };
  const songHash = songKeyOf(song);
  const manifest: KaraokeManifest = {
    ...fixtureManifest({ communityId, audio: "", lyrics: "", title: "", artwork: "", original: true }),
    song, songHash,
  };
  const id = digest({ community: communityId, participant, songHash, sequence: 0 });
  const result = () => store.get<Take>("result:" + id);
  const crowd = new Set<string>();
  memory.sqlite.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)")
    .run("learner_01", digest("author"), start);
  memory.sqlite.prepare("INSERT INTO credential_bindings VALUES(?,?,'moss',6343,?,?)")
    .run("binding_01", "learner_01", participant, start * 1000);
  const operatorEnv = {
    SERVICE_MODE: "internal", SIGNATURE_CHAIN_ID: "6343", PAYMENT_CHAIN_ID: "6343",
    COMMUNITY_ID: communityId, COMMUNITY_ADDRESS: community, PAYMENT_TOKEN: address(4),
    PAYMENTS_CONTRACT: config.operatorPayments, HISTORY_RETENTION_DAYS: "30",
    QUOTE_VALID_FROM: String(start - 3600), QUOTE_VALID_UNTIL: String(start + 3600),
    OPERATOR_ADDRESS: operator, ISSUER: issuer, PRIVATE_KEY: operatorSeed,
  } as Env;
  const binding = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      assert.ok(["/quote", "/prepare", "/result", "/attempt-start"].includes(path));
      if (path === "/result") {
        state.resultReads++;
        const asked = JSON.parse(String(init?.body));
        assert.deepEqual(asked, { ticketId: crowd.has(asked.ticketId) ? asked.ticketId : id });
      }
      if (state.fault === "prepared-only") {
        for (const key of ["ticket:" + id, "manifest:" + digest(manifest)])
          empty.store.set(key, store.get(key));
      }
      let response: Response | null;
      try {
        response = await karaokeRoute(request, operatorEnv,
          state.fault === "empty" || state.fault === "prepared-only" ? empty.store : store, {} as DurableObjectState);
      } catch (error) {
        if (error instanceof Error && error.message === "result_not_final")
          return Response.json({ error: error.message }, { status: 409 });
        throw error;
      }
      assert.ok(response);
      if (path === "/attempt-start" && state.fault === "missing-start") return Response.json(null);
      if (path !== "/result") return response;
      if (state.fault === "lost") throw Error("lost_reply");
      const take = await response.json() as Take;
      const body = take.body;
      switch (state.fault) {
        case "changed": body.endedAt--; break;
        case "other-domain": return Response.json(await sign("result", body, operatorSeed, 31337));
        case "other-ticket": body.ticketId = digest("different ticket"); break;
        case "abandoned": body.status = "abandoned"; break;
        case "replacement": body.revision++; break;
        default: return Response.json(take);
      }
      return Response.json(state.fault === "changed" ? take : await sign("result", body, operatorSeed, 6343));
    },
  } as Fetcher;
  const issuerEnv = { ...operatorEnv, PRIVATE_KEY: issuerSeed, OPERATOR: binding };
  const profile = {
    schema: "pirate.study-private-runtime/5", version: 5, chainId: 6343,
    communityId, sourceChainId: 6343, contract: config.learningRecords,
    releaseHash: digest("fixture release"), speechPolicyHash: digest(journal.policy),
  };
  const env = {
    ...journal.env, STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile),
    KARAOKE_SERVICE_MODE: "internal" as const, KARAOKE_OPERATOR: binding,
    KARAOKE_OPERATOR_ADDRESS: operator, KARAOKE_OPERATOR_ORIGIN: "https://operator.invalid",
    KARAOKE_SIGNER_PRIVATE_KEY: issuerSeed, KARAOKE_COMMUNITY_ADDRESS: community,
    KARAOKE_PAYMENT_CHAIN_ID: "6343", KARAOKE_SIGNATURE_CHAIN_ID: "6343",
    KARAOKE_PAYMENT_TOKEN: address(4), KARAOKE_RPC_URL: "https://offline.invalid",
  };
  requirePrivateKaraoke(env, config, {
    schema: "pirate.community-private-practice/1", communityId,
    installationId: config.installationId, deploymentDigest: digest("fixture deployment"),
    activities: { study: null, dance: null, rewards: null,
      karaoke: { kind: "private-v5", profileHash: digest(profile) } },
  });
  assert.equal(karaokeResultsV4(env, config), false);
  const retained = () => new D1Store(db, start, "karaoke_state");
  const quote = await trustedQuote(issuerEnv, retained());
  const manifestSha256 = digest(manifest);
  await retained().set("manifest:" + manifestSha256, manifest);
  const ticket = await ensureTicket(issuerEnv, retained(), participant, {
    ticketId: id, songHash, sessionKey: session.address, quoteId: quoteIdOf(quote), manifestSha256,
    maxPaidSegments: manifest.segments.length, maxAmount: "0", maxDurationMs: 27000,
    issuedAt: start, expiresAt: start + 142, startedAt: null,
  });
  // Simulated operator capture. No learner input to the recovery reader.
  const startedAt = mode === "late" ? start + 10 : start;
  const elapsed = mode === "ordinary" ? 22 : mode === "late" ? 0 : 7;
  state.now = startedAt + elapsed;
  const attempt: Attempt = {
    ticketId: id, attemptId: digest(id), startedAt, connected: mode !== "ordinary",
    disconnectedAt: mode === "ordinary" ? state.now : null, lastAudioAt: state.now, failedLineIds: [], ended: null,
    closing: null, finalized: false, generation: 1,
  };
  store.set("attempt:" + id, attempt);
  store.set("attemptStart:" + id, await sign("attempt_start", {
    ticketId: id, attemptId: attempt.attemptId, startedAt,
  }, operatorSeed, 6343));
  const capture = (ms: number) => {
    store.set("audioRelay:" + id, { resolvedThroughMs: ms, failedLineIds: [] });
    store.set("words:" + id, sungWords(manifest).filter(word => word.endMs <= ms));
  };
  capture(elapsed * 1000);
  const socket = { deserializeAttachment: () => ({ ticketId: id, generation: 1 }) } as WebSocket;
  if (mode === "early") await onMessage(socket, { type: "finish" }, operatorEnv, store);
  if (mode === "dropped") onClose(socket, store);
  if (mode === "unresolved") store.delete("attempt:" + id); // Only the signed start survives.

  return {
    ports: { env, db, config }, id, ticket, start, state, retained, result, postId: song.postId,
    offer: { songKey: songHash, opensAt: start * 1000, cutoffAt: (start + 60) * 1000 },
    async finishLate() {
      state.now = startedAt + 7;
      capture(7000);
      await onMessage(socket, { type: "finish" }, operatorEnv, store);
      state.now += 10;
      return call<Take>(binding, "/result", { ticketId: id });
    },
    operatorStore: store,
    /** Tickets of one other member, prepared at the operator and never sung. */
    async silent(count: number) {
      const insert = memory.sqlite.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)");
      for (let n = 1; n <= count; n++) {
        const ticketId = digest({ silent: n });
        const silent = await sign("ticket", { ...ticket.body, ticketId, participant: address(9) }, issuerSeed, 6343);
        crowd.add(ticketId);
        insert.run("ticket:" + ticketId, JSON.stringify(silent));
        write("ticket:" + ticketId, silent);
      }
    },
    /** The same take under another ticket, ended `seconds` later. */
    async again(take: RepairedKaraokeTake, seconds: number): Promise<RepairedKaraokeTake> {
      const ticketId = digest({ again: seconds }), { body } = take.result;
      return { ...take, result: await sign("result", { ...body, ticketId, attemptId: digest(ticketId),
        endedAt: body.endedAt + seconds }, operatorSeed, 6343) };
    },
    async connect() {
      const proof = await session.signMessage({ message: "connect:" + id });
      const request = new Request("https://operator.invalid/attempt?ticketId=" + id + "&proof=" + proof,
        { headers: { Upgrade: "websocket" } });
      const ctx = {} as DurableObjectState;
      Object.assign(ctx, { getWebSockets: () => [], acceptWebSocket: () => {} });
      return karaokeRoute(request, operatorEnv, store, ctx);
    },
    unstart() {
      store.delete("audioRelay:" + id);
      store.delete("words:" + id);
      store.delete("attempt:" + id);
      store.delete("attemptStart:" + id);
    },
    rebind() {
      memory.sqlite.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,?)")
        .run("learner_02", digest("other author"), start);
      memory.sqlite.prepare("UPDATE credential_bindings SET account_id=? WHERE subject=?")
        .run("learner_02", participant);
    },
  };
}

// Exercise the real cutoff, slot, reserve, signed result and seal paths.
// Local fixture receipts and a synthetic clock are the only chain inputs.
async function timed(t: import("node:test").TestContext, mode: Exclude<Mode, "ordinary">,
  more = async (take: RepairedKaraokeTake) => [take]) {
  const f = await offline(t, mode);
  const { db, config, env } = f.ports;
  const profile = {
    ...rewardTestProfile, mode: "quicknet-6343" as const, ticketWallet: "",
    quicknet: { numerator: "1", denominator: "2", prizeAtomic: "500",
      delayMs: 600000, sealMarginMs: 60000, verifierCodeHash: digest("verifier") },
  };
  const unavailable = async (): Promise<never> => assert.fail("unexpected provider call");
  const e = await installedEvidence(profile, {
    guard: unavailable, balance: unavailable, position: unavailable, confirmedPosition: unavailable,
    transfer: unavailable, incoming: unavailable, outgoing: async () => [],
  });
  const now = () => e.state.now;
  const store = new RewardStore(db, profile);
  const block = (number: bigint) => ({ number, hash: digest(["block", String(number)]),
    timestamp: BigInt(e.cutoffAt / 1000) + number - 100n });
  const closure = quicknetKaraokeClosure({
    db, config, profile, operatorAddress: env.KARAOKE_OPERATOR_ADDRESS, signatureChainId: 6343,
  }, {
    safe: async () => ({ chainId: 6343, ...block(100n + BigInt(Math.floor((now() - e.cutoffAt) / 1000))) }),
    numbered: async n => block(n), publishedAt: unavailable,
    offchain: async offer => (await Promise.all((await repairKaraokeRewardResults(f.ports, offer)).map(more))).flat(),
  });
  const offers = new RewardOffers(store, {
    mode: profile.mode, closure, qualifiers: unavailable, purchase: unavailable, winnings: unavailable,
    resultSources: { accepted: [profile.resultSourceHash], current: profile.resultSourceHash },
    quicknet: { chain: e.pool, ...groupAnchors(profile, e.request), verifyRound: unavailable },
  }, now);
  const terms = { offerId: "early_finish", songKey: f.offer.songKey, drawingId: "34933571",
    opensAt: e.opensAt, cutoffAt: e.cutoffAt, ticketIds: [], resultSources: [profile.resultSourceHash] };
  const id = terms.offerId;
  e.state.opening = (await offers.reserveOpening(terms)).commitment;
  e.state.next = 8;
  await new RewardPayments(store, e.pool, now).fund("timing_funding", e.deposit, 2, {
    kind: "prefunding", sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0",
  });
  await offers.attach({ ...terms, purchaseHash: e.opening });
  const at = (ms: number) => {
    e.state.now = ms;
    f.state.now = Math.floor(ms / 1000);
  };
  at(e.cutoffAt);
  const pending = async () => {
    await assert.rejects(offers.close(id), /reward_karaoke_pending/);
    await assert.rejects(offers.sealPlan(id), /reward_seal_not_closed/);
    assert.equal((await store.offer(id)).state, "open");
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM reward_closure_snapshots")
      .first<{n: number}>())?.n, 0);
    assert.equal((await db.prepare("SELECT reserved_atomic FROM reward_inventory")
      .first<{reserved_atomic: string}>())?.reserved_atomic, "500");
    assert.equal(f.result(), undefined);
  };
  return { ...f, offers, store, id, at, e, pending, terms,
    beforeMs: groupTerms(profile, terms).beforeMs };
}

test("6343 pending early finish qualifies on retry before nominal song end", async t => {
  const f = await timed(t, "early");
  await f.pending();
  // At +17 the payment grace for a +7 finish has elapsed. Nominal end is +22.
  f.at((f.start + 17) * 1000);
  const closed = await f.offers.close(f.id);
  assert.deepEqual(closed.entries?.map(e => [e.accountId, e.completedAt]),
    [["learner_01", (f.start + 7) * 1000]]);
  assert.equal(f.result()?.body.status, "completed");
  assert.equal(f.state.writes, 1);
});

test("6343 a singer still singing at the cutoff cannot hold the drawing open", async t => {
  const f = await timed(t, "singing");
  // One second before the cutoff on the operator's clock the take could still count.
  f.state.now--;
  await f.pending();
  f.at(f.e.cutoffAt);
  assert.deepEqual((await f.offers.close(f.id)).entries, []);
  const plan = await f.offers.sealPlan(f.id);
  assert.equal(f.result(), undefined);
  f.operatorStore.set("audioRelay:" + f.ticket.body.ticketId, { resolvedThroughMs: 22000, failedLineIds: [] });
  // The song then ends normally. Its result is completed, but after the cutoff.
  f.at((f.start + 40) * 1000);
  assert.deepEqual(await repairKaraokeRewardResults(f.ports, f.terms), []);
  assert.equal(f.result()?.body.status, "completed");
  assert.ok(f.result()!.body.endedAt * 1000 >= f.e.cutoffAt);
  assert.deepEqual(await f.offers.sealPlan(f.id), plan);
});

test("6343 pending disconnect closes without an entry once abandonment is signed", async t => {
  const f = await timed(t, "dropped");
  await f.pending();
  f.at((f.start + 38) * 1000);
  assert.deepEqual((await f.offers.close(f.id)).entries, []);
  assert.equal(f.result()?.body.status, "abandoned");
});

test("6343 signed start alone cannot close or seal, or obstruct a disjoint offer", async t => {
  const f = await timed(t, "unresolved");
  await f.pending();
  // The ticket is unexpired at +40 but its signed maximum duration is only 27s.
  f.at((f.start + 90) * 1000);
  assert.deepEqual(await repairKaraokeRewardResults(f.ports, { ...f.terms,
    opensAt: (f.start + 40) * 1000, cutoffAt: (f.start + 90) * 1000 }), []);
  f.at(f.beforeMs - 1);
  await f.pending();
  f.at(f.beforeMs);
  await assert.rejects(f.offers.close(f.id), /reward_group_close_late/);
  await assert.rejects(f.offers.confirmSeal(f.id, f.e.seal), /reward_seal_not_closed/);
  assert.equal((await f.store.offer(f.id)).settlement_evidence, null);
});

test("6343 start at cutoff cannot enter after the empty roster is sealed", async t => {
  const f = await timed(t, "late");
  assert.deepEqual((await f.offers.close(f.id)).entries, []);
  const plan = await f.offers.sealPlan(f.id);
  f.e.state.seal = plan.commitment;
  f.at(f.e.cutoffAt + 2000);
  await f.offers.confirmSeal(f.id, f.e.seal);
  const sealed = await f.store.offer(f.id);
  assert.ok(sealed.settlement_evidence);
  const late = await f.finishLate();
  assert.equal(late.body.status, "completed");
  assert.ok(late.body.endedAt * 1000 > f.e.cutoffAt);
  f.at(f.state.now * 1000);
  const reads = f.state.resultReads;
  assert.deepEqual((await f.offers.close(f.id)).entries, []);
  assert.deepEqual(await f.offers.sealPlan(f.id), plan);
  assert.equal(f.state.resultReads, reads);
  assert.deepEqual(await f.store.offer(f.id), sealed);
});

test("6343 missing operator or issuer records cannot drop an already indexed singer", async t => {
  const f = await timed(t, "early");
  f.at((f.start + 17) * 1000);
  const recovered = await repairKaraokeRewardResults(f.ports, f.terms);
  assert.equal(recovered.length, 1);
  const open = await f.store.offer(f.id);
  const blocked = async () => {
    await assert.rejects(f.offers.close(f.id), /reward_karaoke_repair_unavailable/);
    await assert.rejects(f.offers.sealPlan(f.id), /reward_seal_not_closed/);
    assert.deepEqual(await f.store.offer(f.id), open);
    assert.equal((await f.ports.db.prepare("SELECT COUNT(*) AS n FROM reward_closure_snapshots")
      .first<{n: number}>())?.n, 0);
    assert.equal((await f.ports.db.prepare("SELECT reserved_atomic FROM reward_inventory")
      .first<{reserved_atomic: string}>())?.reserved_atomic, "500");
  };
  f.state.fault = "empty";
  await blocked();
  f.state.fault = "";
  const key = "ticket:" + f.ticket.body.ticketId;
  await f.retained().delete(key);
  await blocked();
  await f.retained().set(key, f.ticket);
  f.operatorStore.delete(key);
  await blocked();
  f.operatorStore.set(key, f.ticket);
  // A stale prepared replica cannot contradict an already indexed result.
  f.state.fault = "prepared-only";
  await blocked();
  f.state.fault = "";
  const close = await f.offers.close(f.id);
  assert.deepEqual(close.entries?.map(row => row.accountId), ["learner_01"]);
  assert.deepEqual((await f.offers.close(f.id)).entries, close.entries);
  assert.equal(f.state.writes, 1);
});

test("6343 only exact preparation can close empty without a connection", async t => {
  const f = await timed(t, "late");
  f.unstart();
  const key = "ticket:" + f.ticket.body.ticketId;
  const manifest = "manifest:" + f.ticket.body.manifestSha256;
  const saved = f.operatorStore.get(manifest);
  const refused = () => assert.rejects(f.offers.close(f.id), /reward_karaoke_repair_unavailable/);
  f.state.fault = "missing-start"; // Old operator returning an ambiguous null.
  await refused();
  f.state.fault = "";
  f.operatorStore.set(key, { ...f.ticket, body: { ...f.ticket.body, issuedAt: f.start - 1 } });
  await refused();
  f.operatorStore.set(key, f.ticket);
  f.operatorStore.delete(manifest);
  await refused();
  f.operatorStore.set(manifest, saved);
  f.operatorStore.set("audioRelay:" + f.ticket.body.ticketId, { resolvedThroughMs: 1 });
  await refused();
  f.operatorStore.delete("audioRelay:" + f.ticket.body.ticketId);
  assert.deepEqual((await f.offers.close(f.id)).entries, []);
  assert.equal(f.result(), undefined);
});

test("6343 retained attempt repairs the lost signed start even after finalization", async t => {
  const f = await timed(t, "early");
  const key = "attemptStart:" + f.ticket.body.ticketId;
  f.operatorStore.delete(key);
  await f.pending();
  const start = f.operatorStore.get<Signed<AttemptStart>>(key)!;
  assert.equal((await verify(start, "attempt_start", f.ticket.body.operator, 6343)).startedAt, f.start);
  f.operatorStore.delete(key);
  f.at((f.start + 17) * 1000);
  const closed = await f.offers.close(f.id);
  assert.deepEqual(closed.entries?.map(row => row.accountId), ["learner_01"]);
  assert.deepEqual(f.operatorStore.get(key), start);
  assert.equal(f.state.writes, 1);
});

test("6343 interrupted socket start resumes the original clock and signature", async t => {
  const f = await offline(t);
  f.unstart();
  const id = f.ticket.body.ticketId;
  const original = f.state.now;
  f.state.fault = "interrupt-start";
  await assert.rejects(f.connect(), /start_write_interrupted/);
  assert.equal(f.operatorStore.get<Attempt>("attempt:" + id)?.startedAt, original);
  assert.equal(f.operatorStore.get("attemptStart:" + id), undefined);
  f.state.fault = "";
  f.state.now += 2;
  // Stop at the ready frame before Node would need to construct a Workers 101 response.
  const frames: { resumed: boolean; attemptStart: Signed<AttemptStart> }[] = [];
  const prior = Object.getOwnPropertyDescriptor(globalThis, "WebSocketPair");
  Object.defineProperty(globalThis, "WebSocketPair", { configurable: true, value: class {
    1 = { serializeAttachment() {}, send(text: string) {
      frames.push(JSON.parse(text));
      throw Error("ready_frame_captured");
    } };
  } });
  try {
    await assert.rejects(f.connect(), /ready_frame_captured/);
    f.state.now++;
    await assert.rejects(f.connect(), /ready_frame_captured/);
  } finally {
    if (prior) Object.defineProperty(globalThis, "WebSocketPair", prior);
    else Reflect.deleteProperty(globalThis, "WebSocketPair");
  }
  assert.equal(frames.length, 2);
  assert.ok(frames.every(frame => frame.resumed && frame.attemptStart));
  const start = await verify(frames[0].attemptStart, "attempt_start", f.ticket.body.operator, 6343);
  assert.deepEqual(start, { ticketId: id, attemptId: digest(id), startedAt: original });
  assert.deepEqual(frames[1].attemptStart, frames[0].attemptStart);
});

// Reads every ticket for real, so it takes a minute or more.
test("6343 a drawing closes with 20,001 tickets, all but one of them silent", async t => {
  const f = await timed(t, "early");
  f.at((f.start + 17) * 1000);
  await f.silent(20_000);
  const closed = await f.offers.close(f.id);
  assert.deepEqual(closed.entries?.map(e => [e.accountId, e.completedAt]),
    [["learner_01", (f.start + 7) * 1000]]);
});

test("6343 a drawing closes with 20,001 valid takes of one singer, and enters the earliest", async t => {
  const f = await timed(t, "early", async take =>
    [...Array(20_000).fill(await f.again(take, 1)), take]);
  f.at((f.start + 17) * 1000);
  const closed = await f.offers.close(f.id);
  assert.deepEqual(closed.entries?.map(e => [e.accountId, e.completedAt]),
    [["learner_01", (f.start + 7) * 1000]]);
});
