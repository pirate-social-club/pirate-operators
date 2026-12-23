// Identification deadline placement and failure-stage diagnostics. Actual
// reservation handlers, D1, community authorization and queue entrypoints run;
// only the provider transport and the deadline clock are explicit simulations.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { CommunityError } from "../packages/community/common.ts";
import type { ProviderDeadlineTimer } from "../packages/moderation/provider-http.ts";
import type { CanonicalIntentPorts, RecognitionWindow } from "../packages/recognition/canonical-intent.ts";
import { canonicalCommunityClient, type CanonicalClientInputs } from "../packages/recognition/canonical-transport.ts";
import { recognitionFailureEvent, type RecognitionFailureEvent } from "../packages/recognition/failure-diagnostics.ts";
import type { SharedRecognitionEnv } from "../services/shared-recognition-configuration.ts";
import type { RecognitionWake } from "../services/shared-recognition-runtime.ts";
import recognitionWorker from "../services/shared-recognition-worker.ts";
import { journalFault } from "./recognition-journal-fault.ts";
import { reservationFixture, reservationSigner, type ReservationFixture } from "./recognition-reservation-fixture.ts";
import { drive, rows, submit } from "./recognition-reservation-helpers.ts";

const DEADLINE_MS = 30_000;
const FIELDS = new Set(["event", "kind", "action", "reservationId", "operationId", "recordingId", "stage", "elapsedMs", "code", "upstreamStatus"]);
const PRIVATE = ["fixture-key", "fixture-secret", "explicit-fixture-token", "simulated", "custom-", "acrcloud.com", "sample.mp3", "content-type"];

/** Nothing expires unless the test advances this clock. */
function deadlineClock(events: string[]) {
  let now = 0, next = 0;
  const pending = new Map<number, { due: number; expire: () => void }>();
  const timer: ProviderDeadlineTimer = {
    set(expire, ms) {
      const id = ++next;
      pending.set(id, { due: now + ms, expire });
      events.push(`deadline_armed:${ms}`);
      return id;
    },
    clear(id) {
      if (pending.delete(id as number)) events.push("deadline_cleared");
    },
  };
  return {
    timer,
    pending: () => pending.size,
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...pending]) if (t.due <= now) { pending.delete(id); t.expire(); }
    },
  };
}
const identifies = (request: Request) => new URL(request.url).hostname.startsWith("identify-");
/** Runs around the community's actual owner-budget authorization port. */
function aroundAuthorization(f: ReservationFixture, around: (operationId: string, actual: () => Promise<RecognitionWindow>) => Promise<RecognitionWindow>) {
  for (const [id, ports] of f.communities) {
    const actual = ports as CanonicalIntentPorts;
    f.communities.set(id, { ...actual, authorizeRecognition: (operationId, request) => around(operationId, () => actual.authorizeRecognition(operationId, request)) });
  }
}
function assertAllowlisted(event: RecognitionFailureEvent) {
  for (const key of Object.keys(event)) assert.ok(FIELDS.has(key), `unexpected diagnostic field ${key}`);
  assert.ok(Number.isSafeInteger(event.elapsedMs) && event.elapsedMs >= 0);
  assert.match(event.code, /^[a-z0-9_]{1,64}$/);
  const line = JSON.stringify(event);
  for (const value of PRIVATE) assert.ok(!line.includes(value), `diagnostic carries ${value}`);
}
const queueFailures = (events: RecognitionFailureEvent[]) => events.filter(e => e.event === "recognition_queue_failure");

test("a host authorization longer than the deadline still sends the original identification exactly once", async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  const f = await reservationFixture({
    providerTimer: clock.timer, diagnostics: e => { failures.push(e); },
    wrapProvider: inner => ({ request(request) { if (identifies(request)) events.push("send"); return inner.request(request); } }),
  });
  try {
    aroundAuthorization(f, async (operationId, actual) => {
      events.push(`authorize:${operationId}`);
      const window = await actual();
      clock.advance(DEADLINE_MS + 1_000);
      return window;
    });
    const song = await submit(f);
    assert.equal((await drive(f, song.jobId)).phase, "published");
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.state, "received");
    const authorized = `authorize:${calls[0]!.operation_id}`, at = events.indexOf(authorized);
    assert.equal(events.filter(e => e === authorized).length, 1);
    assert.deepEqual(events.slice(at + 1, at + 4), [`deadline_armed:${DEADLINE_MS}`, "send", "deadline_cleared"]);
    // Catalog verification shares identifyMp3: each send directly follows its own freshly armed deadline.
    for (const [i, e] of events.entries()) if (e === "send") assert.equal(events[i - 1], `deadline_armed:${DEADLINE_MS}`);
    assert.equal(clock.pending(), 0);
    assert.deepEqual(failures, []);
  } finally { await f.dispose(); }
});

/** What a failed run left for the next one: no journaled call, the reservation
 * still queued, both charges kept, and nothing sent. */
async function leftBehind(f: ReservationFixture, sends: number) {
  const [reservation] = await rows(f.db, "shared_recognition_reservations"), [gate] = await rows(f.db, "shared_recognition_original_gate");
  return {
    calls: (await rows(f.db, "shared_recognition_original_calls")).length, reservation: reservation!.state,
    fenceHeld: gate!.reservation_id === reservation!.reservation_id,
    charges: (await rows(f.db, "shared_recognition_quota_charges")).length, sends,
  };
}
// The fence is free: a song that has sent nothing gives it up while it waits, so it cannot stop the others.
const LEFT_QUEUED = { calls: 0, reservation: "queued", fenceHeld: false, charges: 2, sends: 0 };

test("a refused host authorization sends nothing, leaves the reservation queued, and the next run sends exactly once", async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  let sends = 0, refused = false, retried: Awaited<ReturnType<typeof leftBehind>> | undefined;
  const f = await reservationFixture({
    providerTimer: clock.timer, diagnostics: e => { failures.push(e); },
    wrapProvider: inner => ({ request(request) { if (identifies(request)) sends++; return inner.request(request); } }),
  });
  try {
    aroundAuthorization(f, async (_operationId, actual) => {
      if (!refused) { refused = true; throw new CommunityError("owner_budget_window_not_current", 409); }
      retried ??= await leftBehind(f, sends);
      return actual();
    });
    const song = await submit(f);
    assert.equal((await drive(f, song.jobId)).phase, "published");
    assert.deepEqual(retried, LEFT_QUEUED);
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.state, "received");
    assert.equal(sends, 1 + (await rows(f.db, "shared_recognition_recordings")).length, "one original identification, then catalog verification");
    assert.equal((await rows(f.db, "shared_recognition_quota_charges")).filter(c => c.operation_id === calls[0]!.operation_id).length, 2,
      "the retry reuses both charges of the one operation");
    const [failure, ...rest] = queueFailures(failures);
    assert.equal(rest.length, 0);
    assertAllowlisted(failure!);
    assert.deepEqual({ ...failure, elapsedMs: 0 }, {
      event: "recognition_queue_failure", kind: "reservation", reservationId: calls[0]!.reservation_id,
      operationId: calls[0]!.operation_id, stage: "authorization", elapsedMs: 0, code: "owner_budget_window_not_current",
    });
  } finally { await f.dispose(); }
});

// Rehearsal run 2 on 2026-12-04: the canonical community read failed at the
// final freshness check, after host authorization and before the send.
test("a community read that fails at the final freshness check sends nothing, and the next run sends exactly once", async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  let sends = 0, failNextRead = false, failed = false, retried: Awaited<ReturnType<typeof leftBehind>> | undefined;
  const f = await reservationFixture({
    providerTimer: clock.timer, diagnostics: e => { failures.push(e); },
    wrapProvider: inner => ({ request(request) { if (identifies(request)) sends++; return inner.request(request); } }),
  });
  try {
    for (const [id, ports] of f.communities) {
      const actual = ports as CanonicalIntentPorts;
      f.communities.set(id, {
        ...actual,
        // Armed after the budget step; fires on the next read made by the
        // service's authority check, which is the final freshness check. The
        // community's own re-read at the end of authorization is let through.
        currentConfiguration: () => {
          if (!failNextRead || !new Error().stack?.includes("loadAuthority")) return actual.currentConfiguration();
          failNextRead = false;
          return Promise.reject(new CommunityError("canonical_community_unavailable", 503));
        },
        authorizeRecognition: async (operationId, request) => {
          if (failed) retried ??= await leftBehind(f, sends);
          const window = await actual.authorizeRecognition(operationId, request);
          if (!failed) { failed = true; failNextRead = true; }
          return window;
        },
      });
    }
    const song = await submit(f);
    assert.equal((await drive(f, song.jobId)).phase, "published");
    assert.equal(failNextRead, false, "the failure was consumed");
    assert.deepEqual(retried, LEFT_QUEUED);
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.state, "received");
    assert.equal(sends, 1 + (await rows(f.db, "shared_recognition_recordings")).length, "one original identification, then catalog verification");
    const [failure, ...rest] = queueFailures(failures);
    assert.equal(rest.length, 0);
    assertAllowlisted(failure!);
    assert.deepEqual({ ...failure, elapsedMs: 0 }, {
      event: "recognition_queue_failure", kind: "reservation", reservationId: calls[0]!.reservation_id,
      operationId: calls[0]!.operation_id, stage: "final_freshness", elapsedMs: 0, code: "canonical_community_unavailable",
    });
  } finally { await f.dispose(); }
});

test("a deadline timer that fails to arm sends nothing, leaves the reservation queued, and the next run sends exactly once", async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  let sends = 0, broken = true, afterWake: Awaited<ReturnType<typeof leftBehind>> | undefined;
  // One-shot local failure after the final checks and before the transport call.
  const timer: ProviderDeadlineTimer = {
    set(expire, ms) { if (broken) { broken = false; throw Error("simulated timer setup failure"); } return clock.timer.set(expire, ms); },
    clear: handle => clock.timer.clear(handle),
  };
  const f = await reservationFixture({
    providerTimer: timer, diagnostics: e => { failures.push(e); },
    wrapProvider: inner => ({ request(request) { if (identifies(request)) sends++; return inner.request(request); } }),
  });
  try {
    const song = await submit(f);
    await song.app.deliver(song.jobId);
    const [reservation] = await rows(f.db, "shared_recognition_reservations");
    await f.runShared(String(reservation!.reservation_id));
    assert.equal(broken, false, "the timer failure fired on that wake");
    afterWake = await leftBehind(f, sends);
    assert.deepEqual(afterWake, LEFT_QUEUED);
    const [failure, ...rest] = queueFailures(failures);
    assert.equal(rest.length, 0);
    assertAllowlisted(failure!);
    const [charge] = await rows(f.db, "shared_recognition_quota_charges");
    assert.deepEqual({ ...failure, elapsedMs: 0 }, {
      event: "recognition_queue_failure", kind: "reservation", reservationId: reservation!.reservation_id,
      operationId: charge!.operation_id, stage: "dispatch_prepare", elapsedMs: 0, code: "unexpected",
    });
    const charges = await rows(f.db, "shared_recognition_quota_charges");
    assert.equal((await drive(f, song.jobId)).phase, "published");
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.state, "received");
    assert.equal(calls[0]!.operation_id, charge!.operation_id);
    assert.equal(sends, 1 + (await rows(f.db, "shared_recognition_recordings")).length, "one original identification, then catalog verification");
    assert.deepEqual((await rows(f.db, "shared_recognition_quota_charges")).filter(c => c.operation_id === calls[0]!.operation_id), charges,
      "recovery keeps the same two charges");
    assert.equal(clock.pending(), 0);
  } finally { await f.dispose(); }
});

test("while a song whose deadline timer failed to arm waits, another song takes the fence and sends exactly once", async () => {
  const events: string[] = [], clock = deadlineClock(events);
  let sends = 0, broken = true;
  const timer: ProviderDeadlineTimer = {
    set(expire, ms) { if (broken) { broken = false; throw Error("simulated timer setup failure"); } return clock.timer.set(expire, ms); },
    clear: handle => clock.timer.clear(handle),
  };
  const f = await reservationFixture({
    providerTimer: timer,
    wrapProvider: inner => ({ request(request) { if (identifies(request)) sends++; return inner.request(request); } }),
  });
  try {
    const waiting = await submit(f);
    await waiting.app.deliver(waiting.jobId);
    const [first] = await rows(f.db, "shared_recognition_reservations");
    await f.runShared(String(first!.reservation_id));
    assert.deepEqual(await leftBehind(f, sends), LEFT_QUEUED);

    const other = await submit(f, 0, "distinct");
    await other.app.deliver(other.jobId);
    const second = (await rows(f.db, "shared_recognition_reservations")).find(r => r.reservation_id !== first!.reservation_id);
    await f.runShared(String(second!.reservation_id));
    assert.equal(sends, 1, "the other song was sent, once");
    assert.deepEqual((await rows(f.db, "shared_recognition_original_calls")).map(c => [c.reservation_id, c.state]), [[second!.reservation_id, "received"]]);
    assert.equal((await rows(f.db, "shared_recognition_reservations")).find(r => r.reservation_id === first!.reservation_id)!.state, "queued");

    // Both end, each with one original identification of its own.
    assert.equal((await drive(f, other.jobId)).phase, "published");
    assert.equal((await drive(f, waiting.jobId)).phase, "published");
    assert.deepEqual((await rows(f.db, "shared_recognition_original_calls")).map(c => [c.reservation_id, c.state]),
      [[second!.reservation_id, "received"], [first!.reservation_id, "received"]]);
    assert.equal(sends, 2 + (await rows(f.db, "shared_recognition_recordings")).length, "two original identifications, then catalog verification");
  } finally { await f.dispose(); }
});

/** Runs `hold` before each batch whose SQL matches, then sends the batch to the
 * actual D1 storage unchanged. Nothing is seeded, skipped or rewritten. */
function holdBatches(database: D1Database, pattern: RegExp, hold: () => Promise<void>) {
  const queries = new WeakMap<object, string>(), originals = new WeakMap<object, D1PreparedStatement>();
  const statement = (actual: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(actual, { get(target, key) {
      if (key === "bind") return (...values: unknown[]) => statement(target.bind(...values), sql);
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    originals.set(proxy, actual); queries.set(proxy, sql);
    return proxy;
  };
  const wrap = <T extends D1Database | D1DatabaseSession>(actual: T): T => new Proxy(actual, { get(target, key) {
    if (key === "withSession" && "withSession" in target)
      return (...args: Parameters<D1Database["withSession"]>) => wrap(target.withSession(...args));
    if (key === "prepare") return (sql: string) => statement(target.prepare(sql), sql);
    if (key === "batch") return async (statements: D1PreparedStatement[]) => {
      if (statements.some(s => pattern.test(queries.get(s) ?? ""))) await hold();
      return target.batch(statements.map(s => originals.get(s) ?? s));
    };
    const value: unknown = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return wrap(database);
}
/** Holds the first `count` matching batches until all of them are waiting. */
function batchBarrier(database: D1Database, pattern: RegExp, count: number) {
  let waiting = 0, open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return holdBatches(database, pattern, async () => {
    if (waiting >= count) return;
    if (++waiting === count) open();
    await opened;
  });
}
const DISPATCH_JOURNAL = /INSERT INTO shared_recognition_original_calls/;

test("a dispatch journal slower than the deadline does not spend it: the request leaves unaborted with a full deadline from handoff", async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  let sends = 0, sent: Request | undefined, abortedAtHandoff: boolean | undefined, journalHeld = false, stalled!: () => void;
  const waiting = new Promise<void>(resolve => { stalled = resolve; });
  const f = await reservationFixture({
    providerTimer: clock.timer, diagnostics: e => { failures.push(e); },
    // While the journal write is pending, more than a whole deadline passes.
    serviceDatabase: db => holdBatches(db, DISPATCH_JOURNAL, async () => {
      journalHeld = true; events.push("journal_pending"); clock.advance(DEADLINE_MS + 1_000); events.push("journal_written");
    }),
    wrapProvider: inner => ({
      request(request) {
        if (!identifies(request)) return inner.request(request);
        sends++; sent = request; abortedAtHandoff = request.signal.aborted; events.push("send");
        stalled();
        return new Promise<Response>(() => {});
      },
    }),
  });
  try {
    const song = await submit(f);
    const driving = drive(f, song.jobId, 0, 4);
    await waiting;
    assert.equal(journalHeld, true);
    assert.equal(abortedAtHandoff, false, "the request is handed over live");
    assert.deepEqual(events, ["journal_pending", "journal_written", `deadline_armed:${DEADLINE_MS}`, "send"]);
    clock.advance(DEADLINE_MS - 1);
    assert.equal(sent!.signal.aborted, false, "the whole deadline runs from handoff");
    clock.advance(1);
    await driving;
    assert.equal((sent!.signal.reason as Error).name, "TimeoutError");
    assert.equal(sends, 1);
    // A send that reached the transport stays unknown, as before.
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.deepEqual(calls.map(c => c.state), ["unknown"]);
    assert.deepEqual(queueFailures(failures).map(e => [e.stage, e.code]), [["dispatch", "deadline_exceeded"]]);
  } finally { await f.dispose(); }
});

test("an owner window that ends while the dispatch journal is written sends nothing, and a later wake outside it never journals", async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  let sends = 0, journals = 0, held = false, narrowed = true, cutoff: number | undefined, offset = 0;
  const serviceNow = () => Date.now() + offset;
  const f = await reservationFixture({
    providerTimer: clock.timer, serviceNow, clientNow: serviceNow, diagnostics: e => { failures.push(e); },
    // The service clock passes the owner window cutoff while the first dispatch journal write is pending.
    serviceDatabase: db => holdBatches(db, DISPATCH_JOURNAL, async () => {
      journals++;
      if (held || cutoff === undefined) return;
      held = true;
      offset += Math.max(0, cutoff * 1000 - serviceNow()) + 1_000;
    }),
    wrapProvider: inner => ({ request(request) { if (identifies(request)) sends++; return inner.request(request); } }),
  });
  try {
    // The host's actual authorization runs; only the window it reports is shortened, as an owner window ending soon would be.
    aroundAuthorization(f, async (_operationId, actual) => {
      const window = await actual();
      cutoff ??= Math.floor(serviceNow() / 1000) + 4;
      return narrowed ? { ...window, expiresAt: Math.min(window.expiresAt, cutoff) } : window;
    });
    const song = await submit(f);
    await song.app.deliver(song.jobId);
    const [reservation] = await rows(f.db, "shared_recognition_reservations");
    const id = String(reservation!.reservation_id);
    await f.runShared(id);
    assert.equal(held, true, "the window ended during the journal write");
    assert.deepEqual(await leftBehind(f, sends), LEFT_QUEUED, "nothing sent and the journal released");
    assert.deepEqual(events, [], "no deadline armed");
    // A later wake replays the owner reservation, which the host does not time-check; the service does.
    const journaled = journals;
    await f.runShared(id);
    assert.equal(journals, journaled, "the expired window stops the run before the journal");
    assert.deepEqual(await leftBehind(f, sends), LEFT_QUEUED);
    const [atHandoff, beforeJournal, ...rest] = queueFailures(failures);
    assert.equal(rest.length, 0);
    for (const failure of [atHandoff!, beforeJournal!]) assertAllowlisted(failure);
    const [charge] = await rows(f.db, "shared_recognition_quota_charges");
    assert.deepEqual([atHandoff!.stage, atHandoff!.code, atHandoff!.operationId], ["handoff_window", "owner_authorization_outside_window", charge!.operation_id]);
    assert.deepEqual([beforeJournal!.stage, beforeJournal!.code], ["authorization_window", "owner_authorization_outside_window"]);
    // A renewed window sends exactly once under the same operation and charges.
    narrowed = false;
    const charges = (await rows(f.db, "shared_recognition_quota_charges")).filter(c => c.operation_id === charge!.operation_id);
    assert.equal(charges.length, 2);
    assert.equal((await drive(f, song.jobId)).phase, "published");
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.deepEqual(calls.map(c => [c.state, c.operation_id]), [["received", charge!.operation_id]]);
    assert.equal(sends, 1 + (await rows(f.db, "shared_recognition_recordings")).length, "one original identification, then catalog verification");
    assert.deepEqual((await rows(f.db, "shared_recognition_quota_charges")).filter(c => c.operation_id === charge!.operation_id), charges);
  } finally { await f.dispose(); }
});

for (const bound of ["service grant", "owner record"] as const) {
  test(`a community reply wider than the ${bound} cannot send once the ${bound} ends during the dispatch journal`, async () => {
    const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
    let sends = 0, journals = 0, offset = 0, ownerExpires: number | undefined;
    const serviceNow = () => Date.now() + offset;
    const f = await reservationFixture({
      providerTimer: clock.timer, serviceNow, diagnostics: e => { failures.push(e); },
      // The service clock passes the bound while the first dispatch journal write is pending.
      serviceDatabase: db => holdBatches(db, DISPATCH_JOURNAL, async () => {
        journals++;
        if (journals === 1) offset += (bound === "owner record" ? ownerExpires! * 1000 - Date.now() : 200_000) + 1_000;
      }),
      wrapProvider: inner => ({ request(request) { if (identifies(request)) sends++; return inner.request(request); } }),
    });
    try {
      const song = await submit(f);
      await song.app.deliver(song.jobId);
      const [reservation] = await rows(f.db, "shared_recognition_reservations");
      const id = String(reservation!.reservation_id), communityId = String(reservation!.community_id);
      // The community's actual authorization runs and then reports a far wider window than its records allow.
      aroundAuthorization(f, async (_operationId, actual) => { await actual(); return { validFrom: 0, expiresAt: 4_000_000_000 }; });
      const seconds = Math.floor(Date.now() / 1000);
      f.grants.set(communityId as `0x${string}`, bound === "service grant"
        ? { validFrom: seconds - 60, expiresAt: seconds + 200 }
        : { validFrom: seconds - 60, expiresAt: 4_000_000_000 });
      if (bound === "owner record") {
        // The clock jumps just past the intent's actual owner record.
        const owner = (await f.communities.get(communityId as `0x${string}`)!.ownerAuthorization()) as { authorization: { expiresAt: number } };
        ownerExpires = owner.authorization.expiresAt;
      }
      await f.runShared(id);
      assert.equal(journals, 1, "the journal was written once");
      assert.deepEqual(await leftBehind(f, sends), LEFT_QUEUED, "nothing sent and the journal released");
      assert.deepEqual(events, [], "no deadline armed");
      await f.runShared(id);
      assert.equal(journals, 1, "a later wake past the bound never journals");
      assert.deepEqual(await leftBehind(f, sends), LEFT_QUEUED);
      const [atHandoff, later, ...rest] = queueFailures(failures);
      assert.equal(rest.length, 0);
      for (const failure of [atHandoff!, later!]) assertAllowlisted(failure);
      assert.deepEqual([atHandoff!.stage, atHandoff!.code], ["handoff_window", "owner_authorization_outside_window"]);
      assert.deepEqual([later!.stage, later!.code], ["authorization_window", "owner_authorization_outside_window"]);
    } finally { await f.dispose(); }
  });
}

test("a journal release that fails keeps the call unknown and it is never sent", async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  let sends = 0, broken = true;
  const timer: ProviderDeadlineTimer = {
    set(expire, ms) { if (broken) { broken = false; throw Error("simulated timer setup failure"); } return clock.timer.set(expire, ms); },
    clear: handle => clock.timer.clear(handle),
  };
  const f = await reservationFixture({
    providerTimer: timer, diagnostics: e => { failures.push(e); },
    serviceDatabase: db => journalFault(db, /DELETE FROM shared_recognition_original_calls/, "before").database,
    wrapProvider: inner => ({ request(request) { if (identifies(request)) sends++; return inner.request(request); } }),
  });
  try {
    const song = await submit(f);
    await drive(f, song.jobId, 0, 6);
    f.restart();
    await drive(f, song.jobId, 0, 6);
    assert.equal(broken, false);
    assert.equal(sends, 0);
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.deepEqual(calls.map(c => c.state), ["unknown"]);
    assert.equal((await rows(f.db, "shared_recognition_reservations"))[0]!.state, "identification_unknown");
    const [failure] = queueFailures(failures);
    assertAllowlisted(failure!);
    assert.deepEqual([failure!.stage, failure!.code, failure!.operationId], ["journal_release", "unexpected", calls[0]!.operation_id]);
  } finally { await f.dispose(); }
});

test("two runs that both pass the final checks journal one call and send once", { timeout: 120_000 }, async () => {
  const failures: RecognitionFailureEvent[] = [];
  let sends = 0, chain: Promise<unknown> = Promise.resolve();
  const f = await reservationFixture({
    diagnostics: e => { failures.push(e); },
    // Each run's dispatch journal waits until the other run's arrives too.
    serviceDatabase: db => batchBarrier(db, DISPATCH_JOURNAL, 2),
    wrapProvider: inner => ({ request(request) { if (identifies(request)) sends++; return inner.request(request); } }),
  });
  try {
    // Host authorization runs one at a time, as two queue runs would reach the community.
    aroundAuthorization(f, (_operationId, actual) => { const run = chain.then(actual); chain = run.catch(() => {}); return run; });
    const song = await submit(f);
    await song.app.deliver(song.jobId);
    const [reservation] = await rows(f.db, "shared_recognition_reservations");
    assert.equal(reservation!.state, "queued");
    const id = String(reservation!.reservation_id);
    await Promise.all([f.runShared(id), f.runShared(id)]);
    assert.equal(sends, 1);
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.state, "received");
    const [failure, ...rest] = queueFailures(failures);
    assert.equal(rest.length, 0);
    assertAllowlisted(failure!);
    assert.deepEqual({ ...failure, elapsedMs: 0 }, {
      event: "recognition_queue_failure", kind: "reservation", reservationId: id, operationId: calls[0]!.operation_id,
      stage: "journal_dispatch", elapsedMs: 0, code: "recognition_original_journal_changed",
    });
    assert.equal((await drive(f, song.jobId)).phase, "published");
    assert.deepEqual(await rows(f.db, "shared_recognition_original_calls"), calls);
  } finally { await f.dispose(); }
});

test("a non-2xx canonical community reply is logged with its HTTP status", async () => {
  const f = await reservationFixture();
  try {
    const config = f.apps[0]!.f.configuration;
    for (const status of [301, 404, 429, 502]) {
      const client = canonicalCommunityClient({
        signer: reservationSigner, chain: {} as CanonicalClientInputs["chain"], currentConfiguration: async () => config,
        transport: async () => new Response("simulated community reply body", { status, headers: { location: "https://elsewhere.example/" } }),
      });
      const error = await client.read(`publication:${crypto.randomUUID()}`).then(() => null, (e: unknown) => e);
      assert.ok(error instanceof CommunityError);
      assert.equal(error.code, "canonical_community_unavailable");
      const event = recognitionFailureEvent({ event: "recognition_request_failure", action: "intent_status", stage: "freshness" }, error, 5);
      assertAllowlisted(event);
      assert.deepEqual(event, {
        event: "recognition_request_failure", action: "intent_status", stage: "freshness", elapsedMs: 5,
        code: "canonical_community_unavailable", upstreamStatus: status,
      });
    }
    const plain = recognitionFailureEvent({ event: "recognition_queue_failure" }, new CommunityError("canonical_community_unavailable", 503), 0);
    assert.equal("upstreamStatus" in plain, false, "no status is invented for an error without a reply");
  } finally { await f.dispose(); }
});

for (const stall of ["response", "body"] as const) test(`a stalled provider ${stall} hits the dispatch deadline and is never sent again`, async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  let sends = 0, sent: Request | undefined, bodyCancelled = false, stalled!: () => void;
  // Resolves once the send is waiting on the provider: for headers in the
  // response case, or after the first body chunk has been read in the body case.
  const waiting = new Promise<void>(resolve => { stalled = resolve; });
  const f = await reservationFixture({
    providerTimer: clock.timer, diagnostics: e => { failures.push(e); },
    wrapProvider: inner => ({
      request(request) {
        if (!identifies(request)) return inner.request(request);
        sends++; sent = request;
        if (stall === "response") { stalled(); return new Promise<Response>(() => {}); }
        return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new TextEncoder().encode('{"status":')); },
          pull() { stalled(); return new Promise<void>(() => {}); },
          cancel() { bodyCancelled = true; },
        }), { status: 200, headers: { "content-type": "application/json" } }));
      },
    }),
  });
  try {
    const song = await submit(f);
    const driving = drive(f, song.jobId, 0, 6);
    await waiting;
    clock.advance(DEADLINE_MS - 1);
    assert.equal(sent!.signal.aborted, false);
    clock.advance(1);
    await driving;
    assert.equal(sent!.signal.aborted, true);
    assert.equal((sent!.signal.reason as Error).name, "TimeoutError");
    if (stall === "body") assert.equal(bodyCancelled, true);
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.state, "unknown");
    const [failure, ...rest] = queueFailures(failures);
    assert.equal(rest.length, 0);
    assertAllowlisted(failure!);
    assert.equal(failure!.stage, stall === "response" ? "dispatch" : "response_body");
    assert.equal(failure!.code, "deadline_exceeded");
    assert.equal(failure!.operationId, calls[0]!.operation_id);
    f.restart();
    await drive(f, song.jobId, 0, 6);
    assert.equal(sends, 1);
    assert.deepEqual(await rows(f.db, "shared_recognition_original_calls"), calls);
  } finally { await f.dispose(); }
});

for (const boundary of ["ambiguous send", "failed receipt write"] as const) test(`${boundary === "ambiguous send" ? "an" : "a"} ${boundary} stays unknown and a later queue wake sends nothing`, async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  const f = await reservationFixture({
    providerTimer: clock.timer, diagnostics: e => { failures.push(e); },
    serviceDatabase: boundary === "failed receipt write"
      ? db => journalFault(db, /UPDATE shared_recognition_original_calls SET state='received'/, "before").database : undefined,
  });
  try {
    if (boundary === "ambiguous send") f.flags.lostIdentify = true;
    const song = await submit(f);
    await drive(f, song.jobId, 0, 4);
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.state, "unknown");
    assert.equal(f.counts.identifies, 1);
    assert.equal(clock.pending(), 0, "the deadline is cleared once the send settles");
    const [failure, ...rest] = queueFailures(failures);
    assert.equal(rest.length, 0);
    assertAllowlisted(failure!);
    assert.equal(failure!.stage, boundary === "ambiguous send" ? "dispatch" : "receipt_persistence");
    assert.equal(failure!.code, "unexpected");
    assert.equal(failure!.operationId, calls[0]!.operation_id);
    f.flags.lostIdentify = false;
    await drive(f, song.jobId, 0, 6);
    f.restart();
    await drive(f, song.jobId, 0, 6);
    assert.equal(f.counts.identifies, 1);
    assert.deepEqual(await rows(f.db, "shared_recognition_original_calls"), calls);
  } finally { await f.dispose(); }
});

test("a failed reservation status request keeps its response and logs the signing stage", async () => {
  const failures: RecognitionFailureEvent[] = [];
  const f = await reservationFixture({ diagnostics: e => { failures.push(e); } });
  try {
    f.flags.lostIdentify = true;
    const song = await submit(f);
    await drive(f, song.jobId, 0, 2);
    const [reservation] = await rows(f.db, "shared_recognition_reservations");
    const seen = f.responses.length;
    f.beforeSign(async () => { throw Error("simulated signer outage"); });
    await drive(f, song.jobId, 0, 1);
    const failed = f.responses.slice(seen).filter(r => r.status !== 200 && r.status !== 202);
    assert.deepEqual(failed, [{ path: "/v1/reservations/status", status: 503, body: JSON.stringify({ error: "recognition_service_unavailable" }) }]);
    const requestFailures = failures.filter(e => e.event === "recognition_request_failure");
    assert.equal(requestFailures.length, 1);
    assertAllowlisted(requestFailures[0]!);
    assert.deepEqual({ ...requestFailures[0], elapsedMs: 0 }, {
      event: "recognition_request_failure", action: "intent_status", reservationId: reservation!.reservation_id,
      stage: "receipt_signing", elapsedMs: 0, code: "unexpected",
    });
  } finally { await f.dispose(); }
});

test("the default diagnostic sink writes one allowlisted JSON line", async () => {
  const logged = mock.method(console, "error", () => {});
  const f = await reservationFixture();
  try {
    f.flags.lostIdentify = true;
    const song = await submit(f);
    await drive(f, song.jobId, 0, 4);
    const lines = logged.mock.calls.map(c => c.arguments).filter(a => String(a[0]).includes("recognition_queue_failure"));
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.length, 1);
    const event = JSON.parse(String(lines[0]![0])) as RecognitionFailureEvent;
    assertAllowlisted(event);
    assert.equal(event.stage, "dispatch");
  } finally { logged.mock.restore(); await f.dispose(); }
});

for (const effect of ["original identification", "catalog verification"] as const) test(`authority revoked while the ${effect} request is being signed sends nothing`, async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  let sends = 0, signings = 0;
  const f = await reservationFixture({
    providerTimer: clock.timer, diagnostics: e => { failures.push(e); },
    wrapProvider: inner => ({ request(request) { if (identifies(request)) sends++; return inner.request(request); } }),
  });
  // The first ACR request signature is the original identification; the second is the first catalog verification.
  const target = effect === "original identification" ? 1 : 2, subtle = crypto.subtle, actual = subtle.sign.bind(subtle);
  const signing = mock.method(subtle, "sign", (algorithm: AlgorithmIdentifier, key: CryptoKey, data: BufferSource) => {
    const content = new TextDecoder().decode(data instanceof ArrayBuffer ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    // The community pairing disappears while this request signature is pending.
    if (content.startsWith("POST\n/v1/identify\n") && ++signings === target) f.communities.clear();
    return actual(algorithm, key, data);
  });
  try {
    const song = await submit(f);
    await drive(f, song.jobId, 0, effect === "original identification" ? 4 : 12);
    assert.equal(signings >= target, true, "the targeted request was prepared");
    assert.equal(sends, target - 1, "the revoked request is never dispatched");
    const failure = queueFailures(failures).find(e => e.kind === (effect === "original identification" ? "reservation" : "recording"));
    assert.ok(failure);
    assertAllowlisted(failure);
    if (effect === "original identification") {
      // Nothing was sent, so nothing is journaled: the reservation stays queued under its charged operation.
      assert.equal((await rows(f.db, "shared_recognition_original_calls")).length, 0);
      assert.equal((await rows(f.db, "shared_recognition_reservations"))[0]!.state, "queued");
      const [charge] = await rows(f.db, "shared_recognition_quota_charges");
      assert.deepEqual([failure.stage, failure.code, failure.operationId], ["freshness", "recognition_pairing_changed", charge!.operation_id]);
    } else {
      assert.deepEqual([failure.stage, failure.code], ["preflight", "recognition_community_unconfigured"]);
    }
  } finally { signing.mock.restore(); await f.dispose(); }
});

test("an oversized provider body fails at once even when its cancellation never settles", async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  let sends = 0, cancelRequested = false;
  const f = await reservationFixture({
    providerTimer: clock.timer, diagnostics: e => { failures.push(e); },
    wrapProvider: inner => ({
      request(request) {
        if (!identifies(request)) return inner.request(request);
        sends++;
        return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new Uint8Array(1024 * 1024 + 1)); },
          cancel() { cancelRequested = true; return new Promise<void>(() => {}); },
        }), { status: 200, headers: { "content-type": "application/json" } }));
      },
    }),
  });
  try {
    const song = await submit(f);
    await drive(f, song.jobId, 0, 4);
    assert.equal(sends, 1);
    assert.equal(cancelRequested, true);
    assert.deepEqual(events, [`deadline_armed:${DEADLINE_MS}`, "deadline_cleared"], "the deadline is cleared without expiring");
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.equal(calls.length, 1);
    assert.deepEqual([calls[0]!.state, calls[0]!.receipt_json], ["unknown", null]);
    const [failure, ...rest] = queueFailures(failures);
    assert.equal(rest.length, 0);
    assertAllowlisted(failure!);
    assert.deepEqual([failure!.stage, failure!.code], ["response_body", "provider_response_too_large"]);
  } finally { await f.dispose(); }
});

test("a recognition Worker that cannot be constructed keeps its responses and logs one configuration event each", async () => {
  const logged = mock.method(console, "error", () => {});
  try {
    const response = await recognitionWorker.fetch(
      new Request("https://recognition.example/v1/reservations/status", { method: "POST", body: "{}" }) as Parameters<typeof recognitionWorker.fetch>[0],
      {} as SharedRecognitionEnv);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { error: "recognition_configuration_unavailable" });
    const wake = { body: { kind: "reservation", reservationId: `0x${"ab".repeat(32)}` }, ack() {}, retry() {} };
    await assert.rejects(recognitionWorker.queue({ messages: [wake] } as unknown as MessageBatch<RecognitionWake>, {} as SharedRecognitionEnv),
      { code: "recognition_configuration_unavailable" });
    const lines = logged.mock.calls.map(c => c.arguments);
    assert.equal(lines.length, 2);
    assert.ok(lines.every(a => a.length === 1));
    const [request, queue] = lines.map(a => JSON.parse(String(a[0])) as RecognitionFailureEvent);
    for (const event of [request!, queue!]) assertAllowlisted(event);
    assert.deepEqual({ ...request, elapsedMs: 0 }, {
      event: "recognition_request_failure", action: "intent_status", stage: "configuration", elapsedMs: 0, code: "recognition_configuration_unavailable",
    });
    assert.deepEqual({ ...queue, elapsedMs: 0 }, {
      event: "recognition_queue_failure", stage: "configuration", elapsedMs: 0, code: "recognition_configuration_unavailable",
    });
  } finally { logged.mock.restore(); }
});

test("a queue batch with one invalid wake still rejects whole and logs one validation event without any body data", async () => {
  const valid = `0x${"ab".repeat(32)}`, recording = `0x${"cd".repeat(32)}`, short = `0x${"ef".repeat(31)}`;
  const cases: Array<{ bodies: unknown[]; rejects: (error: unknown) => boolean; code: string }> = [
    // A valid reservation wake followed by one missing its ID.
    { bodies: [{ kind: "reservation", reservationId: valid }, { kind: "reservation" }],
      rejects: e => e instanceof CommunityError && e.code === "invalid_fields", code: "invalid_fields" },
    // A plain-Error check: a recording ID of the wrong length.
    { bodies: [{ kind: "recording", recordingId: recording }, { kind: "recording", recordingId: short }],
      rejects: e => !(e instanceof CommunityError) && e instanceof Error && e.message === "invalid_recognition_wake", code: "invalid_recognition_wake" },
    // A body that is not an object at all.
    { bodies: [{ kind: "reservation", reservationId: valid }, "unvalidated wake body text"],
      rejects: e => e instanceof CommunityError && e.code === "invalid_object", code: "invalid_object" },
  ];
  for (const { bodies, rejects, code } of cases) {
    const logged = mock.method(console, "error", () => {});
    let settled = 0;
    try {
      const messages = bodies.map(body => ({ body, ack() { settled++; }, retry() { settled++; } }));
      // An empty environment: reading configuration would log a configuration event instead.
      await assert.rejects(recognitionWorker.queue({ messages } as unknown as MessageBatch<RecognitionWake>, {} as SharedRecognitionEnv), rejects);
      assert.equal(settled, 0, "the batch is neither acknowledged nor retried message by message");
      const lines = logged.mock.calls.map(c => c.arguments);
      assert.equal(lines.length, 1);
      assert.equal(lines[0]!.length, 1);
      const line = String(lines[0]![0]), event = JSON.parse(line) as RecognitionFailureEvent;
      assertAllowlisted(event);
      assert.deepEqual({ ...event, elapsedMs: 0 }, { event: "recognition_queue_failure", stage: "wake_validation", elapsedMs: 0, code });
      for (const value of [valid, recording, short, "reservation", "recording", "unvalidated"]) assert.ok(!line.includes(value), `diagnostic carries ${value}`);
    } finally { logged.mock.restore(); }
  }
});
