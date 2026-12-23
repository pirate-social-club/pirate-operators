import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Effect } from "effect";
import type { PublicClient } from "viem";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { verifyOwnerTypedAuthorization } from "../packages/community/owner-authorization-verifier.ts";
import type { SignedOwnerAuthorization } from "../packages/community/owner-authorization-typed-data.ts";
import { publicationStep, type PublicationDriver } from "../packages/community/publication.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import { leaseJob, loadJob, resumeUncertainJob } from "../packages/community/publication-store.ts";
import type { CanonicalCommunity } from "../packages/recognition/canonical-community.ts";
import { canonicalCommunityClient } from "../packages/recognition/canonical-transport.ts";
import { isHostTimeout, markHostTimeout, recognitionFailureCode } from "../packages/recognition/failure-diagnostics.ts";
import { originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import type { RecognitionWake } from "../packages/recognition/wake.ts";
import { ownerBudgetKey, settleOwnerBudget } from "../packages/release/owner-grant.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { firstSongDriver } from "../services/first-song-driver.ts";
import { reservationFixture, reservationSigner, type ReservationFixture } from "./recognition-reservation-fixture.ts";
import { drive, rows, submit } from "./recognition-reservation-helpers.ts";

// Failure cases: a hanging question that is never repeated, or repeated after
// an answer; an abandoned question that charges a second time; a long wait
// after mere silence, or a short one after a refusal; a signed answer reused
// outside the delivery that checked it. Real handlers and D1; ACRCloud, IPFS
// and the chain are simulated.

/** Never answers. Like a real request, it fails at once if it was given up before
 * it was sent, and it is held while it waits: Node may collect a request nobody
 * holds, and its abort then never arrives. */
const waiting = new Set<Request>();
const silent = (request: Request) => new Promise<Response>((_, reject) => {
  waiting.add(request);
  if (request.signal.aborted) reject(request.signal.reason);
  request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
});
interface Wire { payload: { action: string; nonce: string } }
const wireOf = async (request: Request) => JSON.parse(await request.clone().text()) as Wire;

/** Cuts the next `cut` question limits short; every other limit keeps its real
 * length, so an answer from the real site is never late because of the test. */
function shortLimits(t: TestContext) {
  const real = AbortSignal.timeout.bind(AbortSignal), limits: number[] = [], lines: Record<string, unknown>[] = [], state = { cut: 0, scale: 1 };
  const awake = setInterval(() => {}, 1000);
  t.after(() => clearInterval(awake));
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms !== 10000 && ms !== 30000) return real(ms);
    limits.push(ms);
    return real(state.cut-- > 0 ? 150 : ms / state.scale);
  });
  t.mock.method(console, "error", (line: string) => {
    if (line.includes("recognition_host_timeout")) lines.push(JSON.parse(line));
  });
  return { limits, lines, cut: (next: number) => { state.cut = next; }, scale: (by: number) => { state.scale = by; } };
}
function site(f: ReservationFixture, transport: (request: Request) => Promise<Response>) {
  const { f: app } = f.apps[0]!, ports = app.ports.catalog!;
  return {
    answer: (request: Request) => communityCanonicalFetch(request, ports),
    client: canonicalCommunityClient({ signer: reservationSigner, currentConfiguration: app.current, transport,
      chain: { client: app.posts.client, posts: { ...app.posts.profile }, ipfs: app.managed.service.pinTransport } }),
  };
}

/** A song pays for its own lookup and, when it is the first of its recording,
 * for checking the uploaded one; each has its own operation. */
async function recognitionCharges(song: Awaited<ReturnType<typeof submit>>) {
  const { f: app } = song.app, key = ownerBudgetKey(app.grant, "recognition_requests"), id = originalOperationId(reservationId(song.intent));
  const all = (await rows(app.community.db, "spending_reservations")).filter((row) => row.asset === key.asset && row.scope === key.scope);
  const charges = (original: boolean) => all.filter((row) => (row.reservation_id === id) === original).map((row) => [row.status, row.actual]);
  return { original: charges(true), verification: charges(false) };
}

test("a question that hangs is asked once more with a new signature; any answer, long question or departed caller is not", { timeout: 180000 }, async (t) => {
  const f = await reservationFixture();
  t.after(f.dispose);
  const song = await submit(f), asked: Wire[] = [];
  let reply: (request: Request, n: number) => Promise<Response> = silent;
  const { client, answer } = site(f, async (request) => {
    asked.push(await wireOf(request));
    return reply(request, asked.length);
  });
  const { limits, lines, cut } = shortLimits(t);
  const start = (hanging: number) => { asked.length = limits.length = lines.length = 0; cut(hanging); };

  start(1); reply = (request, n) => n === 1 ? silent(request) : answer(request);
  assert.equal((await client.read(song.jobId)).intent.jobId, song.jobId);
  assert.deepEqual(asked.map((wire) => wire.payload.action), ["read", "read"]);
  assert.notEqual(asked[0]!.payload.nonce, asked[1]!.payload.nonce);
  assert.deepEqual(lines.map(({ waitedMs, ...line }) => (assert.ok(Number(waitedMs) >= 100), line)),
    [{ event: "recognition_host_timeout", action: "read", attempt: 1, repeated: true, limitMs: 10000 }]);

  // Headers at once, the body never: silence in the middle of an answer.
  start(1); reply = async (request, n) => n > 1 ? answer(request) :
    new Response(new ReadableStream({ cancel: () => new Promise<void>(() => {}) }), { headers: { "content-type": "application/json" } });
  assert.equal((await client.read(song.jobId)).intent.jobId, song.jobId);
  assert.deepEqual(lines.map((line) => [line.attempt, line.repeated]), [[1, true]]);

  start(2); reply = silent;
  const lost = await client.read(song.jobId).then(() => null, (error: unknown) => error);
  assert.equal(asked.length, 2);
  assert.equal(isHostTimeout(lost), true);
  assert.equal(recognitionFailureCode(lost), "deadline_exceeded");
  assert.deepEqual(lines.map((line) => [line.repeated, line.limitMs]), [[true, 10000], [false, 30000]]);

  start(0); reply = async () => Response.json({ error: "refused" }, { status: 403 });
  const refused = await client.read(song.jobId).then(() => null, (error: unknown) => error);
  assert.ok(refused instanceof CommunityError);
  assert.equal(isHostTimeout(refused), false);
  assert.equal(asked.length, 1);

  start(1); reply = silent;
  await assert.rejects(client.audio(song.intent));
  assert.equal(asked.length, 1, "a whole file is not asked for twice");
  assert.deepEqual(limits, [30000]);

  start(0);
  const caller = new AbortController(), left = client.audio(song.intent, caller.signal).then(() => null, (error: unknown) => error);
  while (asked.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  caller.abort(new Error("caller_left"));
  assert.match(String(await left), /caller_left/);
  assert.equal(asked.length, 1);
  assert.deepEqual(lines, []);
});

test("an abandoned authorization and its repeat reserve and settle one request, whichever finishes first", { timeout: 180000 }, async (t) => {
  for (const abandonedFirst of [true, false]) await t.test(abandonedFirst ? "abandoned first" : "repeat first", async (t) => {
    const f = await reservationFixture();
    t.after(f.dispose);
    const song = await submit(f), { f: app } = f.apps[0]!, operation = originalOperationId(reservationId(song.intent)), order: string[] = [];
    let abandoned: Promise<unknown> | undefined, n = 0, repeatDone = () => {};
    const repeated = new Promise<void>((resolve) => { repeatDone = resolve; });
    const { client, answer } = site(f, async (request) => {
      if (++n === 1) {
        // The site goes on working on a question nobody waits for any more.
        const own = new Request(request.url, { method: "POST", headers: request.headers, body: await request.clone().text() });
        abandoned = (async () => {
          if (!abandonedFirst) await repeated;
          const response = await answer(own);
          order.push("abandoned");
          return response.status;
        })();
        return silent(request);
      }
      if (abandonedFirst) await abandoned;
      const response = await answer(request);
      order.push("repeat");
      return response;
    });
    const { limits, cut } = shortLimits(t);
    cut(1);
    const window = await client.authorize(song.intent, operation);
    repeatDone();
    assert.equal(await abandoned, 200);
    assert.ok(window.expiresAt > window.validFrom && limits.length === 2);
    assert.deepEqual(order, abandonedFirst ? ["abandoned", "repeat"] : ["repeat", "abandoned"]);

    const key = ownerBudgetKey(app.grant, "recognition_requests");
    const reservations = async () => (await rows(app.community.db, "spending_reservations")).filter((row) => row.asset === key.asset && row.scope === key.scope);
    const budget = async () => (await rows(app.community.db, "spending_budgets")).find((row) => row.asset === key.asset && row.scope === key.scope && row.period === key.period)!;
    assert.deepEqual((await reservations()).map((row) => [row.reservation_id, row.request_hash, row.amount]), [[operation, hashJson(song.intent), "1"]]);
    assert.equal((await budget()).reserved, "1");
    await settleOwnerBudget(app.community.db, app.grant, "recognition_requests", operation, "1");
    await settleOwnerBudget(app.community.db, app.grant, "recognition_requests", operation, "1");
    assert.deepEqual([(await budget()).reserved, (await budget()).spent], ["0", "1"]);
  });
});

test("a slow but healthy site, twenty seconds an answer, gets through on the second try and reserves once", { timeout: 180000 }, async (t) => {
  const f = await reservationFixture();
  t.after(f.dispose);
  const song = await submit(f), { f: app } = f.apps[0]!, operation = originalOperationId(reservationId(song.intent)), work: Promise<Response>[] = [];
  // One tenth of the real time: limits of one and three seconds, answers after two.
  const { limits, lines, scale } = shortLimits(t);
  scale(10);
  const { client, answer } = site(f, async (request) => {
    const own = new Request(request.url, { method: "POST", headers: request.headers, body: await request.clone().text() });
    const response = answer(own).then(async (value) => { await new Promise((resolve) => setTimeout(resolve, 2000)); return value; });
    work.push(response);
    return Promise.race([response, silent(request)]);
  });
  const window = await client.authorize(song.intent, operation);
  assert.ok(window.expiresAt > window.validFrom);
  assert.deepEqual(limits, [10000, 30000]);
  assert.deepEqual(lines.map((line) => [line.action, line.repeated]), [["authorize", true]]);
  assert.deepEqual((await Promise.all(work)).map((response) => response.status), [200, 200], "the site finishes both");
  const key = ownerBudgetKey(app.grant, "recognition_requests");
  assert.deepEqual((await rows(app.community.db, "spending_reservations")).filter((row) => row.asset === key.asset && row.scope === key.scope)
    .map((row) => [row.reservation_id, row.amount]), [[operation, "1"]]);
});

test("a chain read that hangs at the site, before or after it reserves, leaves one reservation once it goes on", { timeout: 180000 }, async (t) => {
  for (const hangingRead of [1, 2]) await t.test(hangingRead === 1 ? "opening read" : "closing read", async (t) => {
    const f = await reservationFixture();
    t.after(f.dispose);
    const song = await submit(f), { f: app } = f.apps[0]!, ports = app.ports.catalog!, operation = originalOperationId(reservationId(song.intent));
    let abandoned: Promise<Response> | undefined, n = 0, goOn = () => {}, reads = 0;
    const held = new Promise<void>((resolve) => { goOn = resolve; });
    // The site's answer to the first question only; it is not told that nobody waits any more.
    const hanging = Object.create(ports, { currentConfiguration: { enumerable: true, value: async () => {
      if (++reads === hangingRead) await held;
      return ports.currentConfiguration();
    } } }) as typeof ports;
    const { client, answer } = site(f, async (request) => {
      if (++n > 1) return answer(request);
      abandoned = communityCanonicalFetch(new Request(request.url, { method: "POST", headers: request.headers, body: await request.clone().text() }), hanging);
      return silent(request);
    });
    const { cut } = shortLimits(t), key = ownerBudgetKey(app.grant, "recognition_requests");
    const reserved = async () => (await rows(app.community.db, "spending_reservations"))
      .filter((row) => row.asset === key.asset && row.scope === key.scope).map((row) => [row.reservation_id, row.amount]);
    cut(1);
    const window = await client.authorize(song.intent, operation);
    assert.ok(window.expiresAt > window.validFrom);
    assert.equal(n, 2);
    assert.equal(reads, hangingRead, "the first question still hangs when its repeat is answered");
    assert.deepEqual(await reserved(), [[operation, "1"]]);
    goOn();
    assert.equal((await abandoned!).status, 200);
    assert.deepEqual(await reserved(), [[operation, "1"]]);
  });
});

test("only a community's silence shortens the wait before the next try", { timeout: 180000 }, async (t) => {
  const f = await reservationFixture({ diagnostics: () => {} });
  t.after(f.dispose);
  const song = await submit(f), id = reservationId(song.intent), waits: Array<number | undefined> = [];
  assert.equal(await song.app.deliver(song.jobId), "ack");
  let failure: unknown;
  f.communityOverrides.set(song.intent.communityId, { currentConfiguration: async () => { throw failure; } } as unknown as CanonicalCommunity);
  const run = (attempts: number) => f.runShared(id, { attempts, retry: (options?: QueueRetryOptions) => { waits.push(options?.delaySeconds); } });
  failure = markHostTimeout(new DOMException("no answer", "TimeoutError"));
  for (const attempts of [1, 2, 3, 4]) await run(attempts);
  failure = new DOMException("another limit", "TimeoutError");
  await run(1);
  failure = new CommunityError("recognition_pairing_changed", 403);
  await run(1);
  assert.deepEqual(waits, [5, 15, 60, 60, 60, 60]);
});

test("a community silent for three to five minutes costs queue messages at most, not the song", { timeout: 300000 }, async (t) => {
  for (const [silentFrom, seconds] of [["queued", 180], ["queued", 240], ["enrollment_pending", 300]] as const) await t.test(`${silentFrom}, ${seconds} s`, async (t) => {
    const f = await reservationFixture({ diagnostics: () => {} });
    t.after(f.dispose);
    const song = await submit(f), { f: app } = song.app;
    assert.equal(await song.app.deliver(song.jobId), "ack");
    // The deployed queue drops a message after its third retry; there is no dead
    // letter queue. Seconds here are the queue's, not the clock's. Deliveries do
    // not wait for each other here, so messages are used up as fast as possible.
    let queue: { body: RecognitionWake; attempts: number; at: number }[] = [], dropped = 0, second = 0;
    let silence: { from: number; to: number } | undefined, resumed: number | undefined;
    const absorb = () => {
      f.wakes.length = 0;
      for (const { wake, delaySeconds } of f.sends.splice(0)) queue.push({ body: wake, attempts: 1, at: second + delaySeconds });
    };
    const state = async () => (await rows(f.db, "shared_recognition_reservations"))[0]!.state;
    let phase = "";
    for (; second <= 900 && phase !== "published"; second += 5) {
      if (!silence && await state() === silentFrom) {
        silence = { from: second, to: second + seconds };
        f.communityOverrides.set(song.intent.communityId, { currentConfiguration: async () => {
          throw markHostTimeout(new DOMException("no answer", "TimeoutError"));
        } } as unknown as CanonicalCommunity);
      }
      const silent = silence !== undefined && second < silence.to;
      if (silence && !silent) f.communityOverrides.delete(song.intent.communityId);
      if (second % 60 === 0) await f.recoverShared();
      absorb();
      const due = queue.filter((message) => message.at <= second);
      queue = queue.filter((message) => message.at > second);
      for (const { body, attempts } of due) await f.runShared("", { body, attempts,
        ack: () => { if (silence && !silent) resumed ??= second; },
        retry: (options?: QueueRetryOptions) => {
          if (attempts > 3) dropped++;
          // Two unanswered questions, of ten and thirty seconds, come before the delay.
          else queue.push({ body, attempts: attempts + 1, at: second + 40 + (options?.delaySeconds ?? 60) });
        } });
      absorb();
      if (silence && !silent) {
        app.posts.mine();
        await song.app.deliver(song.jobId);
        phase = (await loadJob(app.community.db, song.jobId)).phase;
      }
    }
    assert.ok(silence, "the song never reached the state under test");
    if (seconds > 180) assert.ok(dropped > 0, "the silence outlasts a message's four deliveries");
    assert.equal(phase, "published");
    assert.ok(resumed !== undefined && resumed - silence.to <= 60, "work goes on within a minute of the first answer");
    assert.equal(f.counts.uploads, 1);
    assert.equal(app.posts.broadcasts(), 1);
    assert.deepEqual(await recognitionCharges(song), { original: [["settled", "1"]], verification: [["reserved", null]] });
  });
});

test("the owner proof asks for chain and safe block together and still refuses a wrong chain before it checks a signature", async () => {
  const asked: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const client = {
    getChainId: async () => { asked.push("chain"); await held; return 1; },
    getBlock: async () => { asked.push("safe"); await held; throw new Error("no safe block"); },
    call: async () => { asked.push("signature"); return { data: "0x01" }; },
  } as unknown as PublicClient;
  const config = { chainId: 6343 } as CommunityConfig, proof = verifyOwnerTypedAuthorization({} as SignedOwnerAuthorization, config,
    { client, currentConfiguration: async () => config, now: () => 1, maxSafeBlockAgeSeconds: 600n });
  assert.deepEqual(asked, ["chain", "safe"]);
  release();
  await assert.rejects(proof, (error: unknown) => error instanceof CommunityError &&
    error.code === "owner_authorization_verification_unavailable" && error.status === 503);
  assert.deepEqual(asked, ["chain", "safe"]);
});

test("a ready answer stands for its own delivery once; a copy, another delivery or another lease asks again", { timeout: 180000 }, async (t) => {
  const f = await reservationFixture();
  t.after(f.dispose);
  const song = await submit(f), { f: app } = song.app, { db } = app.community;
  await song.app.deliver(song.jobId);
  for (let n = 0; n < 12; n++) { await f.recoverShared(); await f.deliverShared(); }
  assert.equal((await rows(f.db, "shared_recognition_reservations"))[0]!.state, "ready");
  const { account_id: account } = (await db.prepare("SELECT account_id FROM media_submissions WHERE submission_id=?").bind(song.submissionId).first<{ account_id: string }>())!;
  await resumeUncertainJob(db, song.jobId, account);
  const job = (await leaseJob(db, song.jobId, Date.now()))!;
  const operation = (await db.prepare("SELECT * FROM external_operations WHERE job_id=? AND step='catalog_reserve'").bind(song.jobId).first<ExternalOperation>())!;
  const questions = () => f.requests.filter((request) => new URL(request.url).pathname === "/v1/reservations/status").length;
  const driver = firstSongDriver(app.ports);
  const ready = async () => {
    const answer = await driver.reconcile(operation, job);
    assert.ok(answer.kind === "confirmed");
    return answer;
  };
  const cost = async (run: () => Promise<unknown>) => { const before = questions(); await run(); return questions() - before; };

  let answer!: Awaited<ReturnType<typeof ready>>;
  assert.equal(await cost(async () => { answer = await ready(); }), 1);
  assert.equal(await cost(() => driver.validate(operation, answer, job)), 0);
  assert.equal(await cost(() => driver.validate(operation, answer, job)), 1, "it stands once");
  answer = await ready();
  assert.equal(await cost(() => driver.validate(operation, structuredClone(answer), job)), 1, "a stored result is not the answer itself");
  assert.equal(await cost(() => firstSongDriver(app.ports).validate(operation, answer, job)), 1, "another delivery");
  await assert.rejects(driver.validate(operation, answer, { ...job, lease_token: "another-lease" }), /publication_lease_lost/);
  assert.deepEqual(await recognitionCharges(song), { original: [["settled", "1"]], verification: [["reserved", null]] });
});

/** A posted song about to be listed, and what listing it asks of the service. */
async function aboutToList(t: TestContext) {
  const f = await reservationFixture();
  t.after(f.dispose);
  const song = await submit(f), { f: app } = song.app, { db } = app.community;
  for (let n = 0; n < 18 && (await loadJob(db, song.jobId)).phase !== "catalog_confirm"; n++) await drive(f, song.jobId, 0, 1);
  assert.equal((await loadJob(db, song.jobId)).phase, "catalog_confirm");
  const asked = (action: "status" | "commit") => f.requests.filter((request) => new URL(request.url).pathname === `/v1/reservations/${action}`).length;
  return {
    f, song, app, db, asked, driver: firstSongDriver(app.ports),
    step: (driver: PublicationDriver) => Effect.runPromise(publicationStep(db, song.jobId, driver)),
    cost: async (run: () => Promise<unknown>) => { const before = asked("status"); await run(); return asked("status") - before; },
  };
}

test("the answer to a commit stands for its own delivery once; a copy, another delivery, operation or lease does not have it", { timeout: 180000 }, async (t) => {
  const { app, asked, cost, driver, step } = await aboutToList(t), before = asked("status");
  let checked = 0;
  assert.equal(await step({ ...driver, async validate(operation, answer, job) {
    checked++;
    assert.ok(job);
    assert.equal(asked("status"), before, "the commit was answered without a question");
    // None of these may use up what the delivery itself was told.
    assert.equal(await cost(() => driver.validate(operation, structuredClone(answer), job)), 1, "a stored result is not the answer itself");
    assert.equal(await cost(() => firstSongDriver(app.ports).validate(operation, answer, job)), 1, "another delivery");
    await assert.rejects(driver.validate({ ...operation, operation_id: hashJson("another operation") }, answer, job), /publication_lease_lost/);
    await assert.rejects(driver.validate(operation, answer, { ...job, lease_token: "another-lease" }), /publication_lease_lost/);
    assert.equal(await cost(() => driver.validate(operation, answer, job)), 0);
    assert.equal(await cost(() => driver.validate(operation, answer, job)), 1, "it stands once");
  } }), "published");
  assert.equal(checked, 1);
  assert.equal(asked("commit"), 1);
});

test("a commit found only by asking is asked about again before it is accepted", { timeout: 180000 }, async (t) => {
  const { f, asked, cost, db, driver, song, step } = await aboutToList(t);
  f.flags.loseCommitAck = true;
  assert.equal(await step(driver), "uncertain");
  const { account_id: account } = (await db.prepare("SELECT account_id FROM media_submissions WHERE submission_id=?").bind(song.submissionId).first<{ account_id: string }>())!;
  await resumeUncertainJob(db, song.jobId, account);
  assert.equal(await cost(async () => assert.equal(await step(driver), "published")), 2);
  assert.equal(asked("commit"), 1);
});

test("a delivery that loses its lease after the commit is answered publishes nothing", { timeout: 180000 }, async (t) => {
  const { asked, cost, db, driver, song, step } = await aboutToList(t);
  await assert.rejects(step({ ...driver, async execute(operation, job) {
    const answer = await driver.execute(operation, job);
    await db.prepare("UPDATE publication_jobs SET lease_token='another-lease' WHERE job_id=?").bind(song.jobId).run();
    return answer;
  } }), /publication_lease_lost/);
  assert.equal((await loadJob(db, song.jobId)).phase, "catalog_confirm");
  // The other holder ends as well; the next one finds the result in the journal.
  await db.prepare("UPDATE publication_jobs SET lease_token=NULL,lease_until=0 WHERE job_id=?").bind(song.jobId).run();
  assert.equal(await cost(async () => assert.equal(await step(driver), "published")), 1, "a result from the journal is asked about, by the same driver too");
  assert.equal(asked("commit"), 1);
});
