// Identification deadline placement and failure-stage diagnostics. Actual
// reservation handlers, D1, community authorization and queue entrypoints run;
// only the provider transport and the deadline clock are explicit simulations.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { CommunityError } from "../packages/community/common.ts";
import type { ProviderDeadlineTimer } from "../packages/moderation/provider-http.ts";
import type { CanonicalIntentPorts } from "../packages/recognition/canonical-intent.ts";
import type { RecognitionFailureEvent } from "../packages/recognition/failure-diagnostics.ts";
import type { SharedRecognitionEnv } from "../services/shared-recognition-configuration.ts";
import type { RecognitionWake } from "../services/shared-recognition-runtime.ts";
import recognitionWorker from "../services/shared-recognition-worker.ts";
import { journalFault } from "./recognition-journal-fault.ts";
import { reservationFixture, type ReservationFixture } from "./recognition-reservation-fixture.ts";
import { drive, rows, submit } from "./recognition-reservation-helpers.ts";

const DEADLINE_MS = 30_000;
const FIELDS = new Set(["event", "kind", "action", "reservationId", "operationId", "recordingId", "stage", "elapsedMs", "code"]);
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
function aroundAuthorization(f: ReservationFixture, around: (operationId: string, actual: () => Promise<void>) => Promise<void>) {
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
      await actual();
      clock.advance(DEADLINE_MS + 1_000);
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

test("a refused host authorization sends nothing and logs the authorization stage", async () => {
  const events: string[] = [], clock = deadlineClock(events), failures: RecognitionFailureEvent[] = [];
  let sends = 0, refused = false;
  const f = await reservationFixture({
    providerTimer: clock.timer, diagnostics: e => { failures.push(e); },
    wrapProvider: inner => ({ request(request) { if (identifies(request)) sends++; return inner.request(request); } }),
  });
  try {
    aroundAuthorization(f, async (_operationId, actual) => {
      if (!refused) { refused = true; throw new CommunityError("owner_budget_window_not_current", 409); }
      await actual();
    });
    const song = await submit(f);
    await drive(f, song.jobId, 0, 6);
    const calls = await rows(f.db, "shared_recognition_original_calls");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.state, "unknown");
    assert.equal(sends, 0);
    assert.deepEqual(events, [], "no deadline is armed for a send that never happens");
    const [failure, ...rest] = queueFailures(failures);
    assert.equal(rest.length, 0);
    assertAllowlisted(failure!);
    assert.deepEqual({ ...failure, elapsedMs: 0 }, {
      event: "recognition_queue_failure", kind: "reservation", reservationId: calls[0]!.reservation_id,
      operationId: calls[0]!.operation_id, stage: "authorization", elapsedMs: 0, code: "owner_budget_window_not_current",
    });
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
      const calls = await rows(f.db, "shared_recognition_original_calls");
      assert.equal(calls[0]!.state, "unknown");
      assert.deepEqual([failure.stage, failure.code, failure.operationId], ["freshness", "recognition_pairing_changed", calls[0]!.operation_id]);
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
