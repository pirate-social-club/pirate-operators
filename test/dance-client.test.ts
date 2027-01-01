import test from "node:test";
import assert from "node:assert/strict";
import {
  createDanceClient,
  DanceClientError,
} from "../apps/web/src/dance/client.ts";
import {
  identicalCommand,
  type DanceJournal,
  type DanceJournalEntry,
  type DanceJournalScope,
} from "../apps/web/src/dance/journal.ts";
import { danceFixture, dh } from "./dance-fixture.ts";
class MemoryJournal implements DanceJournal {
  pending: DanceJournalEntry | null = null;
  entries = new Map<string, DanceJournalEntry>();
  recent: DanceJournalEntry | null = null;
  broken = false;
  async reserve(e: DanceJournalEntry) {
    if (this.broken) throw Error("journal disk full");
    if (this.pending) return structuredClone(this.pending);
    const old = this.entries.get(e.subject);
    if (old) return structuredClone(old);
    this.pending = structuredClone(e);
    return e;
  }
  async active(_s: DanceJournalScope) {
    return this.pending && structuredClone(this.pending);
  }
  async latest(_s: DanceJournalScope) {
    return this.recent && structuredClone(this.recent);
  }
  async acknowledge(_s: DanceJournalScope) {
    this.recent = null;
  }
  async accept(e: DanceJournalEntry, r: string) {
    assert.ok(this.pending && identicalCommand(this.pending, e));
    this.entries.set(e.subject, { ...e, receiptJson: r });
    this.recent = this.entries.get(e.subject)!;
    this.pending = null;
  }
  async definiteCaptureReset(_s: DanceJournalScope) {
    if (this.pending) throw Error("dance_response_unknown");
    this.entries.delete("capture");
    if (this.recent?.subject === "capture") this.recent = null;
  }
  async rejectExpired(e: DanceJournalEntry) {
    assert.equal(this.pending?.commandId, e.commandId);
    this.pending = null;
    this.entries.delete("capture");
  }
}
const options = (journal: DanceJournal, fetcher: typeof fetch) => ({
  communityId: dh(1),
  accountId: "owner",
  csrf: "fixture",
  journal,
  fetcher,
  isCurrent: () => true,
});
test("reload replays original uncertain Pass before opposite/different command; durable write precedes dispatch", async () => {
  const journal = new MemoryJournal(),
    bodies: string[] = [];
  const transport: typeof fetch = async (_url, init) => {
    assert.ok(journal.pending);
    bodies.push(String(init?.body));
    if (bodies.length === 1)
      throw Error("modeled network loss before acceptance");
    const b = JSON.parse(String(init?.body));
    return Response.json({
      commandId: b.commandId,
      reviewId: "review_1",
      state: "decision_pending",
    });
  };
  const a = createDanceClient(options(journal, transport));
  await assert.rejects(
    a.decide("review_1", 1, "pass", "reviewer-policy-v5"),
    /dance_response_unknown/,
  );
  a.dispose();
  const b = createDanceClient(options(journal, transport));
  await assert.rejects(
    b.decide("review_1", 1, "not_passed", "reviewer-policy-v5"),
    /dance_original_command_recovered/,
  );
  assert.equal(
    bodies.length,
    1,
    "an opposite command never implicitly retries the original",
  );
  const original = journal.pending!;
  const recovered = await b.recover();
  assert.equal(recovered?.commandId, original.commandId);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(JSON.parse(bodies[1]).verdict, "pass");
  await assert.rejects(
    b.decide("review_1", 1, "not_passed", "reviewer-policy-v5"),
    /dance_original_command_recovered/,
  );
  assert.equal(bodies.length, 2);
});
test("uncertain submission cannot retarget across reload or reset; storage failure sends no request", async () => {
  const j = new MemoryJournal();
  let fetches = 0;
  const fetcher: typeof fetch = async () => {
    fetches++;
    throw Error("unknown");
  };
  const a = createDanceClient(options(j, fetcher));
  await assert.rejects(
    a.submit("capture_a", "media_a", dh(2)),
    /dance_response_unknown/,
  );
  const b = createDanceClient(options(j, fetcher));
  await assert.rejects(
    b.submit("capture_b", "media_b", dh(3)),
    /dance_original_command_recovered/,
  );
  assert.equal(fetches, 1, "the replacement capture is never dispatched");
  const original = structuredClone(j.pending);
  await assert.rejects(b.recover(), /dance_response_unknown/);
  assert.deepEqual(
    j.pending,
    original,
    "explicit recovery retains the same unknown original",
  );
  assert.equal(JSON.parse(j.pending!.bodyJson).captureId, "capture_a");
  await assert.rejects(b.resetDefiniteCapture(), /dance_response_unknown/);
  const full = new MemoryJournal();
  full.broken = true;
  const c = createDanceClient(options(full, fetcher));
  const prior = fetches;
  await assert.rejects(
    c.decide("review_2", 1, "pass", "reviewer-policy-v5"),
    /journal disk full/,
  );
  assert.equal(fetches, prior);
});
test("authoritative pre-acceptance expiry allows fresh capture; 403 preserves unknown command identity", async () => {
  const j = new MemoryJournal(),
    fetcher: typeof fetch = async () =>
      Response.json({ error: "dance_capture_expired" }, { status: 410 });
  const c = createDanceClient(options(j, fetcher));
  await assert.rejects(c.submit("c", "m", dh(2)), /dance_capture_expired/);
  assert.equal(j.pending, null);
  await c.resetDefiniteCapture();
  const denied = createDanceClient(
    options(j, async () =>
      Response.json({ error: "session_required" }, { status: 403 }),
    ),
  );
  await assert.rejects(denied.submit("c2", "m2", dh(3)), /session_required/);
  assert.ok(j.pending);
});
for (const status of [401, 403]) {
  test(`plain-text ${status} after a private result loads is a definite loss of access`, async () => {
    const model = danceFixture();
    const prepared = await model.prepare();
    const review = await model.store.review(prepared.reviewId);
    let requests = 0;
    const journal = new MemoryJournal();
    const client = createDanceClient({
      ...options(journal, async () => {
        if (++requests === 1) return Response.json(review);
        return new Response("authoritative private access denial", { status });
      }),
      accountId: "learner",
    });
    assert.equal((await client.get(review.reviewId)).reviewId, review.reviewId);
    await assert.rejects(client.get(review.reviewId), (error) => {
      assert.ok(error instanceof DanceClientError);
      assert.equal(error.status, status);
      assert.equal(error.unknown, false);
      return true;
    });
    client.dispose();
  });
}

test("plain-text denial during original-command recovery leaves the journal bytes unchanged", async () => {
  const model = danceFixture(),
    prepared = await model.prepare();
  const review = await model.store.review(prepared.reviewId);
  const journal = new MemoryJournal(),
    bodies: string[] = [];
  const client = createDanceClient({
    ...options(journal, async (_url, init) => {
      if (init?.method !== "POST") return Response.json(review);
      bodies.push(String(init.body));
      if (bodies.length === 1) throw Error("fixture lost write response");
      return new Response("forbidden", { status: 403 });
    }),
    accountId: "learner",
  });
  await assert.rejects(
    client.withdraw(review.reviewId, review.revision),
    /dance_response_unknown/,
  );
  const original = structuredClone(journal.pending);
  await assert.rejects(client.recover(), (error) => {
    assert.ok(error instanceof DanceClientError);
    assert.equal(error.status, 403);
    assert.equal(error.unknown, false);
    return true;
  });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.deepEqual(journal.pending, original);
  client.dispose();
});

test("malformed success and server-error bodies preserve uncertain original write identity", async () => {
  for (const status of [200, 500]) {
    const journal = new MemoryJournal();
    const client = createDanceClient(
      options(journal, async () => new Response("not JSON", { status })),
    );
    await assert.rejects(client.withdraw("review_1", 1), (error) => {
      assert.ok(error instanceof DanceClientError);
      assert.equal(error.unknown, true);
      if (status === 500) assert.equal(error.status, 500);
      return true;
    });
    assert.ok(journal.pending);
    assert.equal(journal.pending.path, "reviews/review_1/withdraw");
    client.dispose();
  }
});
