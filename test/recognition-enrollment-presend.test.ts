// Catalog upload and verification sends that fail before the provider request.
// The actual queue entrypoint, D1, community authorization, owner budget and
// catalog adapters run; only the provider, the deadline timer, the service
// clock and named database acknowledgements are simulated.
import assert from "node:assert/strict";
import test from "node:test";
import { hashJson, publicId } from "../packages/community/common.ts";
import { signRecognitionRequest } from "../packages/recognition/authorization.ts";
import { RecognitionStore } from "../packages/recognition/store.ts";
import { ENROLLMENT_CLAIM_LEASE_MS } from "../packages/recognition/worker.ts";
import type { ProviderDeadlineTimer } from "../packages/moderation/provider-http.ts";
import type { CanonicalIntentPorts } from "../packages/recognition/canonical-intent.ts";
import type { RecognitionFailureEvent } from "../packages/recognition/failure-diagnostics.ts";
import { reservationFixture, type ReservationFixture } from "./recognition-reservation-fixture.ts";
import { rows, submit } from "./recognition-reservation-helpers.ts";

type Effect = "upload" | "verify";
const STATES = {
  upload: { prior: "pending", unknown: "upload_unknown", released: "upload_released" },
  verify: { prior: "processing", unknown: "verification_unknown", released: "verify_released" },
} as const;

/** Each batch passes through `onBatch`, which may act before or after the real write or throw. */
function intercept(database: D1Database, onBatch: (sql: string, values: unknown[], run: () => Promise<D1Result[]>) => Promise<D1Result[]>) {
  const originals = new WeakMap<object, D1PreparedStatement>(), queries = new WeakMap<object, string>(), bindings = new WeakMap<object, unknown[]>();
  const statement = (actual: D1PreparedStatement, sql: string, values: unknown[] = []): D1PreparedStatement => {
    const proxy = new Proxy(actual, { get(target, key) {
      if (key === "bind") return (...next: unknown[]) => statement(target.bind(...next), sql, next);
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    originals.set(proxy, actual); queries.set(proxy, sql); bindings.set(proxy, values);
    return proxy;
  };
  const wrap = <T extends D1Database | D1DatabaseSession>(actual: T): T => new Proxy(actual, { get(target, key) {
    if (key === "withSession" && "withSession" in target)
      return (...args: Parameters<D1Database["withSession"]>) => wrap(target.withSession(...args));
    if (key === "prepare") return (sql: string) => statement(target.prepare(sql), sql);
    if (key === "batch") return (statements: D1PreparedStatement[]) => onBatch(
      statements.map(s => queries.get(s) ?? "").join("\n"), statements.flatMap(s => bindings.get(s) ?? []),
      () => target.batch(statements.map(s => originals.get(s) ?? s)));
    const value: unknown = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return wrap(database);
}

interface Harness {
  f: ReservationFixture;
  /** The first community's job, whose reservation enrolled the recording. */
  jobId: string;
  id: string;
  communityId: string;
  failures: RecognitionFailureEvent[];
  /** Service clock offset in milliseconds; the communities keep real time. */
  offset: { ms: number };
  timer: { failNextArm: boolean };
  /** Set per test; runs for every service batch. */
  batch: { hook?: (sql: string, values: unknown[], run: () => Promise<D1Result[]>) => Promise<D1Result[]> };
  /** Actual provider requests, counted separately. */
  sends: () => { uploads: number; identifies: number; lookups: number };
  run(): Promise<void>;
  recording(): Promise<Record<string, unknown>>;
  events(kind: string): Promise<Record<string, unknown>[]>;
  /** Charges of uploads and verifications: everything charged after enrollment except per-attempt lookups. */
  paid(): Promise<Map<string, number>>;
  ownerReservations(): Promise<string[]>;
}

/** A fresh enrollment, through original identification, stopped before the upload. */
async function harness(secondCommunity = false): Promise<Harness> {
  const failures: RecognitionFailureEvent[] = [], offset = { ms: 0 }, timer = { failNextArm: false }, batch: Harness["batch"] = {};
  const deadline: ProviderDeadlineTimer = {
    set(expire, ms) {
      if (timer.failNextArm) { timer.failNextArm = false; throw new Error("simulated deadline timer failure"); }
      return setTimeout(expire, ms);
    },
    clear(handle) { clearTimeout(handle as ReturnType<typeof setTimeout>); },
  };
  const f = await reservationFixture({
    secondCommunity,
    providerTimer: deadline, serviceNow: () => Date.now() + offset.ms, diagnostics: e => { failures.push(e); },
    serviceDatabase: db => intercept(db, (sql, values, run) => batch.hook ? batch.hook(sql, values, run) : run()),
  });
  const song = await submit(f);
  await song.app.deliver(song.jobId);
  const [reservation] = await rows(f.db, "shared_recognition_reservations");
  await f.runShared(String(reservation!.reservation_id));
  const [recording] = await rows(f.db, "shared_recognition_recordings");
  assert.equal(recording?.state, "pending");
  const id = String(recording!.recording_id), communityId = String(reservation!.community_id),
    before = new Set((await rows(f.db, "shared_recognition_quota_charges")).map(c => `${c.operation_id}:${c.scope}`));
  const communityDb = f.apps.find(app => app.f.configuration.communityId === communityId)!.f.community.db;
  const base = { ...f.counts };
  return {
    f, jobId: song.jobId, id, communityId, failures, offset, timer, batch,
    sends: () => ({ uploads: f.counts.uploads - base.uploads, identifies: f.counts.identifies - base.identifies, lookups: f.counts.lookups - base.lookups }),
    run: () => f.runRecording(id),
    recording: async () => (await rows(f.db, "shared_recognition_recordings")).find(r => r.recording_id === id)!,
    events: async kind => (await rows(f.db, "shared_recognition_events")).filter(e => e.recording_id === id && e.kind === kind),
    async paid() {
      const lookups = new Set(Array.from({ length: 64 }, (_, i) => hashJson({ purpose: "recognition-effect/1", recordingId: id, effect: "lookup", attempt: i + 1 })));
      const counts = new Map<string, number>();
      for (const c of await rows(f.db, "shared_recognition_quota_charges")) {
        const op = String(c.operation_id);
        if (!before.has(`${op}:${c.scope}`) && !lookups.has(op as `0x${string}`)) counts.set(op, (counts.get(op) ?? 0) + 1);
      }
      return counts;
    },
    ownerReservations: async () => (await rows(communityDb, "spending_reservations")).map(r => String(r.reservation_id)),
  };
}
/** Upload, so the next run verifies. */
async function toVerify(h: Harness) {
  await h.run();
  assert.equal((await h.recording()).state, "processing");
  assert.equal(h.sends().uploads, 1);
  h.failures.length = 0;
}
const sent = (h: Harness, effect: Effect) => effect === "upload" ? h.sends().uploads : h.sends().identifies;
const isCharge = (sql: string) => /INSERT INTO shared_recognition_quota_charges/.test(sql);
const isJournal = (effect: Effect) => (sql: string, values: unknown[]) => /INSERT INTO shared_recognition_events/.test(sql) && values[0] === STATES[effect].unknown;
const isRelease = (effect: Effect) => (sql: string, values: unknown[]) => /INSERT INTO shared_recognition_events/.test(sql) && values[0] === STATES[effect].released;
const recordingFailures = (h: Harness) => h.failures.filter(e => e.kind === "recording").map(e => [e.stage, e.code]);
const evidence = (row: Record<string, unknown>) => JSON.parse(String(row.evidence_json)) as { attempt: number; operationId: string };
/** Wraps the community's ports for this recording, for host-side faults. */
function aroundPorts(h: Harness, wrap: (actual: CanonicalIntentPorts) => Partial<CanonicalIntentPorts>) {
  const actual = h.f.communities.get(h.communityId as `0x${string}`)!;
  h.f.communities.set(h.communityId as `0x${string}`, { ...actual, ...wrap(actual) });
}

for (const effect of ["upload", "verify"] as const) {
  test(`${effect}: two pre-send failures in fresh processes, then exactly one send under one spending identity`, async () => {
    const h = await harness();
    try {
      if (effect === "verify") await toVerify(h);
      const reservedBefore = (await h.ownerReservations()).length;
      // The first wake loses the acknowledgement of its (applied) paid charges.
      // Changed: they are the first charges of a wake, because its lookup is free.
      let charges = 0, lose = true;
      h.batch.hook = async (sql, _values, run) => {
        const result = await run();
        if (isCharge(sql) && ++charges === 1 && lose) { lose = false; throw new Error("simulated lost charge acknowledgement"); }
        return result;
      };
      await h.run();
      assert.equal(sent(h, effect), 0);
      // The second wake, in a new process, fails after the charges replay:
      // upload at the source read, verify after its host reservation is applied.
      h.f.restart(); charges = 0;
      let failed = false;
      if (effect === "upload") aroundPorts(h, actual => ({
        ownerAuthorization: async () => {
          if (charges >= 1 && !failed) { failed = true; throw new Error("simulated community read failure"); }
          return actual.ownerAuthorization();
        },
      }));
      else aroundPorts(h, actual => ({
        authorizeRecognition: async (operationId, request) => {
          const window = await actual.authorizeRecognition(operationId, request);
          if (!failed) { failed = true; throw new Error("simulated lost host reservation acknowledgement"); }
          return window;
        },
      }));
      await h.run();
      assert.equal(failed, true);
      assert.equal(sent(h, effect), 0);
      assert.equal((await h.recording()).state, STATES[effect].prior);
      assert.deepEqual(await h.events(STATES[effect].unknown), [], "nothing journaled by either failure");
      assert.deepEqual(await h.events(STATES[effect].released), []);
      // The third wake, in another new process, sends once.
      h.f.restart();
      await h.run();
      assert.equal(sent(h, effect), 1);
      assert.equal((await h.recording()).state, effect === "upload" ? "processing" : "ready");
      const paid = await h.paid(), [journal, ...more] = await h.events(STATES[effect].unknown);
      assert.equal(more.length, 0);
      assert.equal(paid.get(evidence(journal!).operationId), 2, "one service and one community charge for the effect");
      assert.equal(paid.size, effect === "upload" ? 1 : 2, "no other paid identity (the upload's own, for verify)");
      assert.equal(evidence(journal!).attempt, (await h.recording()).attempt, "the journal names the true claim attempt");
      const reserved = (await h.ownerReservations()).slice(reservedBefore);
      assert.deepEqual(reserved, effect === "verify" ? [evidence(journal!).operationId] : [], "one owner reservation per verification");
      assert.equal(recordingFailures(h).length, 2);
    } finally { await h.f.dispose(); }
  });

  test(`${effect}: a window that ends during the journal write sends nothing, releases it, and a later wake never journals`, async () => {
    const h = await harness();
    try {
      if (effect === "verify") await toVerify(h);
      const seconds = Math.floor(Date.now() / 1000);
      h.f.grants.set(h.communityId as `0x${string}`, { validFrom: seconds - 60, expiresAt: seconds + 10 });
      // The journal applies; while its acknowledgement is pending the service
      // clock passes the grant, but not the 60-second claim lease.
      h.batch.hook = async (sql, values, run) => {
        const result = await run();
        if (isJournal(effect)(sql, values)) h.offset.ms += 30_000;
        return result;
      };
      await h.run();
      assert.equal(sent(h, effect), 0);
      assert.equal((await h.recording()).state, STATES[effect].prior);
      assert.equal((await h.events(STATES[effect].unknown)).length, 1);
      assert.equal((await h.events(STATES[effect].released)).length, 1);
      await h.run();
      assert.equal(sent(h, effect), 0);
      assert.equal((await h.events(STATES[effect].unknown)).length, 1, "the later wake stops before the journal");
      assert.deepEqual(recordingFailures(h), [
        ["handoff_window", "owner_authorization_outside_window"],
        ["preflight", "owner_authorization_outside_window"],
      ]);
    } finally { await h.f.dispose(); }
  });

  test(`${effect}: a deadline timer that fails to arm releases the journal and the next run sends exactly once`, async () => {
    const h = await harness();
    try {
      if (effect === "verify") await toVerify(h);
      h.timer.failNextArm = true;
      await h.run();
      assert.equal(sent(h, effect), 0);
      assert.equal((await h.recording()).state, STATES[effect].prior);
      const [released] = await h.events(STATES[effect].released), [journal] = await h.events(STATES[effect].unknown);
      const exact = (e: { attempt: number; operationId: string }) => [e.attempt, e.operationId];
      assert.deepEqual(exact(evidence(released!)), exact(evidence(journal!)), "the release names the exact dispatch");
      h.f.restart();
      await h.run();
      assert.equal(sent(h, effect), 1);
      const journals = await h.events(STATES[effect].unknown);
      assert.equal(journals.length, 2);
      assert.equal(evidence(journals[1]!).operationId, evidence(journals[0]!).operationId, "the same spending identity");
      assert.notEqual(evidence(journals[1]!).attempt, evidence(journals[0]!).attempt, "a new claim attempt");
      const paid = await h.paid();
      assert.equal(paid.get(evidence(journals[0]!).operationId), 2, "the released attempt's charges were replayed, not repeated");
      assert.equal(paid.size, effect === "upload" ? 1 : 2, "no other paid identity (the upload's own, for verify)");
    } finally { await h.f.dispose(); }
  });

  test(`${effect}: a release that fails keeps the dispatch unknown and it is never sent`, async () => {
    const h = await harness();
    try {
      if (effect === "verify") await toVerify(h);
      h.timer.failNextArm = true;
      h.batch.hook = async (sql, values, run) => {
        if (isRelease(effect)(sql, values)) throw new Error("simulated release write failure");
        return run();
      };
      await h.run();
      h.batch.hook = undefined;
      for (let i = 0; i < 2; i++) { h.f.restart(); await h.run(); }
      assert.equal(sent(h, effect), 0);
      assert.equal((await h.recording()).state, STATES[effect].unknown);
      assert.deepEqual(recordingFailures(h)[0], ["journal_release", "unexpected"]);
    } finally { await h.f.dispose(); }
  });

  test(`${effect}: a release applied with its acknowledgement lost follows persisted state and the next run sends once`, async () => {
    const h = await harness();
    try {
      if (effect === "verify") await toVerify(h);
      h.timer.failNextArm = true;
      h.batch.hook = async (sql, values, run) => {
        const result = await run();
        if (isRelease(effect)(sql, values)) throw new Error("simulated lost release acknowledgement");
        return result;
      };
      await h.run();
      h.batch.hook = undefined;
      assert.equal((await h.recording()).state, STATES[effect].prior, "the release committed");
      h.f.restart();
      await h.run();
      assert.equal(sent(h, effect), 1);
      const journals = await h.events(STATES[effect].unknown), paid = await h.paid();
      assert.equal(journals.length, 2);
      assert.equal(evidence(journals[1]!).operationId, evidence(journals[0]!).operationId);
      assert.equal(paid.get(evidence(journals[0]!).operationId), 2, "the released attempt's charges were replayed, not repeated");
    } finally { await h.f.dispose(); }
  });

  test(`${effect}: a journal applied with its acknowledgement lost stays unknown and is never sent`, async () => {
    const h = await harness();
    try {
      if (effect === "verify") await toVerify(h);
      let lost = false;
      h.batch.hook = async (sql, values, run) => {
        const result = await run();
        if (!lost && isJournal(effect)(sql, values)) { lost = true; throw new Error("simulated lost journal acknowledgement"); }
        return result;
      };
      await h.run();
      for (let i = 0; i < 2; i++) { h.f.restart(); await h.run(); }
      assert.equal(sent(h, effect), 0);
      assert.equal((await h.recording()).state, STATES[effect].unknown);
      assert.deepEqual(await h.events(STATES[effect].released), []);
    } finally { await h.f.dispose(); }
  });

  test(`${effect}: a claim lease that lapses during the journal releases it, and a successor that took over is never rewound`, async () => {
    for (const successor of [false, true]) {
      const h = await harness();
      try {
        if (effect === "verify") await toVerify(h);
        let once = false;
        h.batch.hook = async (sql, values, run) => {
          const result = await run();
          if (!once && isJournal(effect)(sql, values)) {
            once = true;
            h.offset.ms += ENROLLMENT_CLAIM_LEASE_MS + 1_000;
            if (successor) await h.run();
          }
          return result;
        };
        await h.run();
        h.batch.hook = undefined;
        assert.equal(sent(h, effect), 0);
        // The innermost stage is reported: a stale claimant's refused release names itself.
        assert.deepEqual(recordingFailures(h), successor
          ? [["journal_release", "recognition_release_unresolved"]]
          : [["handoff_window", "recognition_claim_lost"]]);
        if (!successor) {
          assert.equal((await h.recording()).state, STATES[effect].prior);
          h.f.restart(); await h.run();
          assert.equal(sent(h, effect), 1);
        } else {
          assert.equal((await h.recording()).state, STATES[effect].unknown, "the stale claimant did not rewind the successor's row");
          assert.deepEqual(await h.events(STATES[effect].released), []);
          h.f.restart(); await h.run();
          assert.equal(sent(h, effect), 0);
        }
      } finally { await h.f.dispose(); }
    }
  });

  test(`${effect}: two racing wakes produce one send`, async () => {
    const h = await harness();
    try {
      if (effect === "verify") await toVerify(h);
      await Promise.all([h.run(), h.run()]);
      for (let i = 0; i < 2; i++) await h.run();
      assert.equal(sent(h, effect), 1);
      assert.equal((await h.events(STATES[effect].unknown)).length, 1);
    } finally { await h.f.dispose(); }
  });
}

test("upload: an ambiguous send is reconciled from the catalog and never repeated", async () => {
  const h = await harness();
  try {
    h.f.flags.lostUpload = true;
    await h.run();
    h.f.flags.lostUpload = false;
    assert.equal((await h.recording()).state, "upload_unknown");
    for (let i = 0; i < 2; i++) { h.f.restart(); await h.run(); }
    assert.equal(h.sends().uploads, 1);
    assert.equal((await h.recording()).state, "ready");
    assert.ok(h.sends().lookups >= 2, "lookups are counted apart from uploads");
  } finally { await h.f.dispose(); }
});

test("verify: an ambiguous send waits for its receipt and is never repeated", async () => {
  const h = await harness();
  try {
    await toVerify(h);
    h.f.flags.lostIdentify = true;
    await h.run();
    h.f.flags.lostIdentify = false;
    for (let i = 0; i < 2; i++) { h.f.restart(); await h.run(); }
    assert.equal(h.sends().identifies, 1);
    assert.equal((await h.recording()).state, "verification_unknown");
  } finally { await h.f.dispose(); }
});

// Changed: a further check used to be billed separately. A song pays for one.
test("verify: a known inconclusive verification is followed by a fresh one under the same charge", async () => {
  const h = await harness();
  try {
    await toVerify(h);
    const reservedBefore = (await h.ownerReservations()).length;
    h.f.flags.inconclusive = true;
    await h.run();
    h.f.flags.inconclusive = false;
    assert.equal((await h.recording()).state, "processing");
    h.f.restart();
    await h.run();
    assert.equal((await h.recording()).state, "ready");
    assert.equal(h.sends().identifies, 2);
    const journals = (await h.events("verification_unknown")).map(evidence);
    assert.equal(journals.length, 2);
    assert.equal(journals[0]!.operationId, journals[1]!.operationId);
    assert.equal((await h.paid()).get(journals[0]!.operationId), 2, "once for the service and once for the community");
    assert.deepEqual((await h.ownerReservations()).slice(reservedBefore), [journals[0]!.operationId]);
  } finally { await h.f.dispose(); }
});

/** A signed reservation cancellation from a community's own publisher. */
async function cancel(f: ReservationFixture, index: number, jobId: string) {
  const app = f.apps[index]!, config = await app.f.current(), now = Math.floor(Date.now() / 1000);
  const signed = await signRecognitionRequest(app.f.ports.managed.publisher, { namespace: f.profile.namespace as `0x${string}`,
    profileSha256: f.profile.sha256 as `0x${string}`, communityId: config.communityId, communityOrigin: config.app.origin,
    serviceOrigin: f.profile.origin, configurationRevision: config.configurationRevision, action: "intent_cancel", nonce: publicId(),
    issuedAt: now, expiresAt: now + 120 }, { jobId });
  const response = await f.fetch(new Request(f.profile.origin + "/v1/reservations/cancel", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(signed) }));
  assert.equal(response.status, 202, await response.clone().text());
}
/**
 * Two communities' reservations on one shared recording. A enrolled it
 * through the actual flow. B submits the same audio through its own actual
 * community; the one seeded step links B's real reservation to the recording,
 * because the namespace gate keeps a second original identification waiting
 * while the recording is pending.
 */
async function twoCommunities() {
  const h = await harness(true), b = await submit(h.f, 1);
  await b.app.deliver(b.jobId);
  const rowB = (await rows(h.f.db, "shared_recognition_reservations")).find(r => r.community_id !== h.communityId)!;
  const intentB = JSON.parse(String(rowB.intent_json)) as { audioSha256: string };
  assert.equal(intentB.audioSha256, (await h.recording()).audio_sha256, "the same audio, so the same recording");
  await h.f.db.prepare("UPDATE shared_recognition_reservations SET state='enrollment_pending',recording_id=? WHERE reservation_id=?")
    .bind(h.id, rowB.reservation_id).run();
  const store = new RecognitionStore(h.f.db, h.f.profile.namespace), communityB = String(rowB.community_id);
  const scopes = async (op: string) => (await rows(h.f.db, "shared_recognition_quota_charges")).filter(c => c.operation_id === op).map(c => String(c.scope)).sort();
  const expected = (community: string) => [`recognition:${h.f.profile.namespace}:${community}:effects`, `recognition:${h.f.profile.namespace}:effects`].sort();
  return { h, communityB, store, scopes, expected, sourceCommunity: async () => (await store.source(h.id))?.communityId };
}

test("a paid upload and verification are charged to their source's community, not another association, across a retry", async () => {
  const { h, communityB, scopes, expected, sourceCommunity } = await twoCommunities();
  try {
    // A is cancelled; B is the only eligible source, while A's reservation row stays first.
    await cancel(h.f, 0, h.jobId);
    assert.equal(await sourceCommunity(), communityB);
    for (const effect of ["upload", "verify"] as const) {
      h.timer.failNextArm = true;
      await h.run();
      assert.equal((await h.recording()).state, STATES[effect].prior, "released before the retry");
      h.f.restart();
      await h.run();
      assert.equal(sent(h, effect), 1);
      const journals = (await h.events(STATES[effect].unknown)).map(evidence);
      assert.equal(journals.length, 2);
      assert.equal(journals[0]!.operationId, journals[1]!.operationId);
      assert.deepEqual(await scopes(journals[0]!.operationId), expected(communityB), `${effect}: the service and B only`);
    }
    assert.equal((await h.recording()).state, "ready");
  } finally { await h.f.dispose(); }
});

for (const effect of ["upload", "verify"] as const) {
  test(`${effect}: a source withdrawn after preflight and before the journal sends nothing, even with another eligible association`, async () => {
    const { h, communityB, scopes, expected, sourceCommunity } = await twoCommunities();
    try {
      if (effect === "verify") await toVerify(h);
      assert.equal(await sourceCommunity(), h.communityId, "A is the checked source");
      // After every check passed for A, and before the journal batch runs, A is cancelled. B stays eligible.
      let done = false;
      h.batch.hook = async (sql, values, run) => {
        if (!done && isJournal(effect)(sql, values)) { done = true; await cancel(h.f, 0, h.jobId); }
        return run();
      };
      await h.run();
      h.batch.hook = undefined;
      assert.equal(done, true);
      assert.equal(sent(h, effect), 0);
      assert.equal((await h.recording()).state, STATES[effect].prior, "nothing journaled");
      assert.deepEqual(await h.events(STATES[effect].unknown), []);
      assert.deepEqual(recordingFailures(h), [["journal_dispatch", "recognition_claim_or_association_changed"]]);
      // A later wake reselects B and authorizes afresh.
      assert.equal(await sourceCommunity(), communityB);
      h.f.restart();
      await h.run();
      assert.equal(sent(h, effect), 1);
      const [journal] = (await h.events(STATES[effect].unknown)).map(evidence);
      assert.deepEqual(await scopes(journal!.operationId), expected(communityB));
    } finally { await h.f.dispose(); }
  });
}
