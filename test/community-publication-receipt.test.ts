import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { TransactionNotFoundError } from "viem";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import {
  recoverCommunityJobs,
  runCommunityJob,
  type PublicationWakeMessage,
  type PublicationWakeQueue,
} from "../services/community-jobs.ts";
import { journalFault } from "./recognition-journal-fault.ts";
import { reservationFixture, type ReservationFixture } from "./recognition-reservation-fixture.ts";
import { rows, submit } from "./recognition-reservation-helpers.ts";

interface ManagedResponseTrace {
  path: string;
  status: number;
  error: string | null;
  resultState: string | null;
}

interface ReadyRoundTrace {
  round: number;
  deliver: string;
  phase: string;
  errorCode: string | null;
}

async function sanitizedReadyDiagnostics(
  f: ReservationFixture,
  app: ReservationFixture["apps"][number],
  jobId: string,
  ready: Awaited<ReturnType<typeof loadJob>>,
  rounds: ReadyRoundTrace[],
  managedResponses: ManagedResponseTrace[],
) {
  const {
    community: { db },
    managed,
  } = app.f;
  let progress: Record<string, unknown> = {};
  try {
    progress = JSON.parse(ready.progress_json) as Record<string, unknown>;
  } catch {
    progress = { parseError: true };
  }
  const jobMeta = await db
    .withSession("first-primary")
    .prepare("SELECT error_code,attempts,due_at,lease_until FROM publication_jobs WHERE job_id=?")
    .bind(jobId)
    .first<{ error_code: string | null; attempts: number; due_at: number; lease_until: number }>();
  const operations = (await rows(db, "external_operations"))
    .filter((row) => row.job_id === jobId)
    .map((row) => ({
      step: row.step,
      status: row.status,
      errorCode: row.error_code ?? null,
      hasPrepared: row.prepared_json !== null,
      hasResult: row.result_json !== null,
      hasProviderId: row.provider_id !== null,
    }));
  const fundedPins = (
    await managed.db
      .prepare(
        "SELECT operation_id,state,provider_receipt_json IS NOT NULL AS has_receipt,result_json IS NOT NULL AS has_result FROM funded_pins ORDER BY rowid",
      )
      .all<Record<string, unknown>>()
  ).results.map((row) => ({
    operationId: String(row.operation_id).slice(0, 14),
    state: row.state,
    hasProviderReceipt: Boolean(row.has_receipt),
    hasResult: Boolean(row.has_result),
  }));
  const ownerReleases = await managed.db
    .prepare("SELECT COUNT(*) AS n FROM owner_releases WHERE job_id=?")
    .bind(jobId)
    .first<{ n: number }>();
  const spendingReservations = (
    await managed.db
      .prepare("SELECT asset,status FROM spending_reservations ORDER BY rowid")
      .all<Record<string, unknown>>()
  ).results;
  const reservations = (
    await f.db
      .prepare("SELECT state,recording_id IS NOT NULL AS has_recording FROM shared_recognition_reservations WHERE job_id=?")
      .bind(jobId)
      .all<Record<string, unknown>>()
  ).results;
  const recordings = (
    await f.db
      .prepare("SELECT state,attempt,lease_until FROM shared_recognition_recordings ORDER BY rowid")
      .all<Record<string, unknown>>()
  ).results.map((row) => ({
    state: row.state,
    attempt: row.attempt,
    leaseActive: Number(row.lease_until) > Date.now(),
  }));
  return JSON.stringify({
    job: {
      phase: ready.phase,
      revision: ready.revision,
      errorCode: jobMeta?.error_code ?? null,
      attempts: jobMeta?.attempts ?? null,
      resumePhase: typeof progress.resumePhase === "string" ? progress.resumePhase : null,
      progressKeys: Object.keys(progress).sort(),
    },
    rounds,
    operations,
    fundedPins,
    ownerReleaseCount: ownerReleases?.n ?? 0,
    spendingReservations,
    managedResponses,
    recognition: {
      reservations,
      recordings,
      responses: f.responses.map(({ path, status }) => ({ path, status })),
    },
  });
}

// Enter through login, upload, seal, shared recognition and pinning. Only the
// queue clock and the fixture chain's visibility are controlled below.
async function readyToPost(t: TestContext) {
  const f = await reservationFixture();
  t.after(() => f.dispose());
  const { app, jobId, session } = await submit(f);
  const {
    ports,
    posts,
    community: { db },
  } = app.f;
  const managedResponses: ManagedResponseTrace[] = [];
  const originalManagedTransport = ports.managed.transport!;
  ports.managed.transport = async (request) => {
    const response = await originalManagedTransport(request);
    let error: string | null = null;
    let resultState: string | null = null;
    try {
      const parsed = (await response.clone().json()) as {
        error?: unknown;
        state?: unknown;
        result?: { state?: unknown };
      };
      if (typeof parsed.error === "string") error = parsed.error;
      if (typeof parsed.result?.state === "string") resultState = parsed.result.state;
      else if (typeof parsed.state === "string") resultState = parsed.state;
    } catch {
      // Ignore non-JSON body in diagnostic probe.
    }
    managedResponses.push({
      path: new URL(request.url).pathname,
      status: response.status,
      error,
      resultState,
    });
    return response;
  };
  const rounds: ReadyRoundTrace[] = [];
  try {
    for (let i = 0; i < 18; i++) {
      await f.recoverShared();
      for (let n = 0; n < 6 && f.wakes.length; n++) await f.deliverShared();
      posts.mine();
      const deliver = await app.deliver(jobId);
      const step = await loadJob(db, jobId);
      const meta = await db
        .withSession("first-primary")
        .prepare("SELECT error_code FROM publication_jobs WHERE job_id=?")
        .bind(jobId)
        .first<{ error_code: string | null }>();
      rounds.push({
        round: i + 1,
        deliver,
        phase: step.phase,
        errorCode: meta?.error_code ?? null,
      });
      assert.ok(
        deliver === "ack" || deliver === "retry",
        deliver === "ack" || deliver === "retry"
          ? undefined
          : await sanitizedReadyDiagnostics(f, app, jobId, step, rounds, managedResponses),
      );
      if (step.phase === "publication") break;
    }
  } finally {
    ports.managed.transport = originalManagedTransport;
  }
  const ready = await loadJob(db, jobId);
  assert.equal(
    ready.phase,
    "publication",
    ready.phase === "publication"
      ? undefined
      : await sanitizedReadyDiagnostics(f, app, jobId, ready, rounds, managedResponses),
  );
  assert.equal(posts.broadcasts(), 0);
  app.queue.length = 0;
  let now = Date.now() + 1000;
  ports.clock = { now: () => now };
  // Nothing is mined during the first run unless a test says so.
  ports.receiptPause = async () => {};
  const pending: (PublicationWakeMessage & { delay: number })[] = [];
  const jobs: PublicationWakeQueue = {
    async send(message, options) {
      pending.push({ ...message, delay: options?.delaySeconds ?? 0 });
    },
  };
  return {
    f,
    jobId,
    db,
    posts,
    ports,
    jobs,
    pending,
    start: () => runCommunityJob(ports, jobs, jobId, ready.revision),
    deliver: (wake: PublicationWakeMessage) =>
      runCommunityJob(ports, jobs, wake.jobId, wake.revision),
    advance(ms: number) {
      now += ms;
    },
    cron: () => recoverCommunityJobs(db, jobs, now),
    async resume() {
      const response = await session.write(
        `/api/jobs/${encodeURIComponent(jobId)}/resume`,
        "POST",
        "{}",
        { "content-type": "application/json" },
      );
      assert.equal(response.status, 200, await response.clone().text());
      assert.deepEqual(app.queue.splice(0), [jobId]);
      // POST /api/jobs/:id/resume defaults due_at to wall-clock Date.now().
      // Align the frozen queue clock so slow wall time cannot skip leaseJob.
      now = Math.max(now, Date.now());
      assert.equal(await app.deliver(jobId), "ack");
    },
    operation: async () => {
      const ops = (await rows(db, "external_operations")).filter(
        (r) => r.step === "publication",
      );
      assert.equal(ops.length, 1);
      return ops[0]!;
    },
  };
}

test("a queued receipt check and competing deliveries settle the same mined posting once", async (t) => {
  const s = await readyToPost(t);
  assert.equal(await s.start(), "uncertain");
  const original = await s.operation();
  assert.equal(original.status, "uncertain");
  const binding = JSON.parse(
    (await catalogObligation(s.db, s.jobId)).posting_json!,
  );
  assert.equal(s.posts.broadcasts(), 1);
  assert.deepEqual(s.pending, [
    {
      jobId: s.jobId,
      revision: (await loadJob(s.db, s.jobId)).revision,
      delay: 2,
    },
  ]);
  const wake = s.pending.shift()!;
  s.advance(2000);
  await s.cron();
  assert.equal(s.pending.length, 0);
  s.posts.mine();
  await Promise.all([s.deliver(wake), s.deliver(wake)]);
  await s.deliver(wake);
  assert.deepEqual(s.pending, [
    { jobId: s.jobId, revision: wake.revision! + 1, delay: 0 },
  ]);
  assert.equal((await loadJob(s.db, s.jobId)).phase, "catalog_confirm");
  assert.equal(await s.deliver(s.pending.shift()!), "published");
  const confirmed = await s.operation();
  assert.equal(confirmed.operation_id, original.operation_id);
  assert.equal(confirmed.request_hash, original.request_hash);
  assert.equal(confirmed.prepared_json, original.prepared_json);
  assert.equal(confirmed.provider_id, binding.transactionHash);
  assert.equal(confirmed.status, "confirmed");
  assert.equal((await catalogObligation(s.db, s.jobId)).state, "complete");
  assert.equal(s.posts.broadcasts(), 1);
  assert.equal(s.f.counts.uploads, 1);
  assert.equal(s.pending.length, 0);
});

test("a lost receipt wake is recovered by cron and its late delivery is stale", async (t) => {
  const s = await readyToPost(t);
  await s.start();
  const dropped = s.pending.shift()!;
  assert.equal(dropped.delay, 2);
  s.posts.mine();
  s.advance(60_000);
  await s.cron();
  assert.deepEqual(s.pending, [{ ...dropped, delay: 0 }]);
  assert.equal(await s.deliver(s.pending.shift()!), "catalog_confirm");
  await s.deliver(dropped);
  assert.equal(s.pending.length, 1);
  assert.equal(s.posts.broadcasts(), 1);
});

test("failed receipt enqueue releases the revision for immediate maintenance recovery", async (t) => {
  const s = await readyToPost(t);
  const send = s.jobs.send;
  s.jobs.send = async () => {
    throw new Error("queue_unavailable");
  };
  await assert.rejects(s.start(), /queue_unavailable/);
  s.jobs.send = send;
  s.posts.mine();
  await s.cron();
  assert.equal(s.pending.length, 1);
  assert.equal(await s.deliver(s.pending.shift()!), "catalog_confirm");
  assert.equal(s.posts.broadcasts(), 1);
});

// Simulate propagation lag. The node has lost both the transaction and
// its pending nonce, so ordinary reconciliation would authorize another send.
function loseVisibility(s: Awaited<ReturnType<typeof readyToPost>>) {
  const client = s.posts.client;
  const read = client.getTransaction;
  const count = client.getTransactionCount;
  client.getTransaction = async ({ hash }) => {
    throw new TransactionNotFoundError({ hash: hash! });
  };
  client.getTransactionCount = async () => 3;
  return () => {
    client.getTransaction = read;
    client.getTransactionCount = count;
  };
}

test("the quick check and a subsequent cron tick cannot replay during propagation", async (t) => {
  const s = await readyToPost(t);
  await s.start();
  assert.equal(s.pending.length, 1);
  const restore = loseVisibility(s);
  s.advance(2000);
  assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
  assert.equal(s.pending.length, 0);
  assert.equal(s.posts.broadcasts(), 1);
  assert.equal(
    (await rows(s.db, "external_operation_reconciliations")).length,
    0,
  );
  s.advance(500);
  await s.cron();
  for (const wake of s.pending.splice(0)) await s.deliver(wake);
  assert.equal(s.posts.broadcasts(), 1);
  restore();
  s.posts.mine();
  s.advance(60_000);
  await s.cron();
  assert.equal(await s.deliver(s.pending.shift()!), "catalog_confirm");
  assert.equal(s.posts.broadcasts(), 1);
});

test("a posting mined just after its send is confirmed by the run that sent it", async (t) => {
  const s = await readyToPost(t);
  let looks = 0;
  s.ports.receiptPause = async () => {
    if (++looks === 2) s.posts.mine();
  };
  assert.equal(await s.start(), "catalog_confirm");
  assert.equal(looks, 2);
  assert.equal((await s.operation()).status, "confirmed");
  assert.deepEqual(s.pending.map((wake) => wake.delay), [0]);
  assert.equal(s.posts.broadcasts(), 1);
});

test("a visible receipt above the confirmed head is looked at again without cron or another send", async (t) => {
  const s = await readyToPost(t);
  await s.start();
  const client = s.posts.client;
  const head = client.getBlockNumber;
  s.posts.mine();
  const { transactionHash: hash } = JSON.parse(
    (await catalogObligation(s.db, s.jobId)).posting_json!,
  );
  const receipt = await client.getTransactionReceipt({ hash });
  client.getBlockNumber = async () => receipt.blockNumber;
  s.advance(2000);
  assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
  assert.equal((await s.operation()).status, "uncertain");
  assert.deepEqual(s.pending.map((wake) => wake.delay), [3]);
  client.getBlockNumber = head;
  s.advance(3000);
  assert.equal(await s.deliver(s.pending.shift()!), "catalog_confirm");
  assert.equal(s.posts.broadcasts(), 1);
});

test("a posting that stays unconfirmed is observed four times and then left to cron", async (t) => {
  const s = await readyToPost(t);
  await s.start();
  const delays: number[] = [];
  while (s.pending.length) {
    const wake = s.pending.shift()!;
    delays.push(wake.delay);
    s.advance(wake.delay * 1000);
    assert.equal(await s.deliver(wake), "uncertain");
  }
  assert.deepEqual(delays, [2, 3, 5, 10]);
  assert.equal(s.posts.broadcasts(), 1);
  s.posts.mine();
  s.advance(60_000);
  await s.cron();
  assert.equal(await s.deliver(s.pending.shift()!), "catalog_confirm");
  assert.equal(s.posts.broadcasts(), 1);
});

test("retained posting bytes before a lost bind acknowledgement do not prove submission", async (t) => {
  const s = await readyToPost(t);
  s.f.flags.loseBindAck = true;
  assert.equal(await s.start(), "uncertain");
  assert.ok((await catalogObligation(s.db, s.jobId)).posting_json);
  assert.equal((await s.operation()).status, "uncertain");
  assert.equal(s.pending.length, 0);
  assert.equal(s.posts.broadcasts(), 0);
});

test("a failed send with no observable transaction has no accelerated retry", async (t) => {
  const s = await readyToPost(t);
  let sends = 0;
  s.posts.client.sendRawTransaction = async () => {
    sends++;
    throw new Error("send_failed");
  };
  assert.equal(await s.start(), "uncertain");
  assert.equal(sends, 1);
  assert.equal(s.pending.length, 0);
  assert.equal(s.posts.broadcasts(), 0);
  const { progress_json } = await loadJob(s.db, s.jobId);
  assert.equal(JSON.parse(progress_json).executeErrorCode, "publication_pending");
  assert.doesNotMatch(progress_json, /send_failed/);
});

test("a transaction lookup returning a different hash cannot request a receipt wake", async (t) => {
  const s = await readyToPost(t);
  const client = s.posts.client;
  const read = client.getTransaction.bind(client);
  client.getTransaction = async (args) => ({
    ...(await read(args)),
    hash: `0x${"aa".repeat(32)}` as const,
  });
  assert.equal(await s.start(), "uncertain");
  assert.equal(s.posts.broadcasts(), 1);
  assert.equal(s.pending.length, 0);
});

for (const route of ["cron", "owner resume"] as const) {
  test(`${route} cannot replay after the primary commits uncertainty but the worker dies before scheduling`, async (t) => {
    const s = await readyToPost(t);
    const fault = journalFault(
      s.db,
      (_, values) =>
        values[0] === "uncertain" && values[1] === "external_result_uncertain",
    );
    s.ports.db = fault.database;
    await assert.rejects(s.start(), /simulated process death/);
    assert.ok(fault.fired());
    s.ports.db = s.db;
    assert.equal((await loadJob(s.db, s.jobId)).phase, "uncertain");
    assert.equal(s.pending.length, 0);
    const restore = loseVisibility(s);
    if (route === "cron") {
      await s.cron();
      assert.equal(s.pending.length, 1);
      await s.deliver(s.pending.shift()!);
    } else {
      await s.resume();
    }
    assert.equal(s.posts.broadcasts(), 1);
    assert.equal((await s.operation()).status, "uncertain");
    restore();
    s.posts.mine();
    s.advance(60_000);
    await s.cron();
    assert.equal(await s.deliver(s.pending.shift()!), "catalog_confirm");
    assert.equal(s.posts.broadcasts(), 1);
  });
}

test("an authenticated unversioned resume after the quick check cannot resend the posting", async (t) => {
  const s = await readyToPost(t);
  await s.start();
  s.advance(2000);
  assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
  const restore = loseVisibility(s);
  s.advance(500);
  await s.resume();
  assert.equal(s.posts.broadcasts(), 1);
  assert.equal(
    (await rows(s.db, "external_operation_reconciliations")).length,
    0,
  );
  restore();
  s.posts.mine();
  await s.resume();
  assert.equal((await loadJob(s.db, s.jobId)).phase, "catalog_confirm");
  assert.equal(s.posts.broadcasts(), 1);
});

test("wall-clock drift before resume cannot stall receipt transition to catalog_confirm", async (t) => {
  const s = await readyToPost(t);
  await s.start();
  s.advance(2000);
  assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
  const restore = loseVisibility(s);
  s.advance(500);
  const realNow = Date.now;
  Date.now = () => realNow() + 10_000;
  try {
    await s.resume();
    assert.equal(s.posts.broadcasts(), 1);
    assert.equal(
      (await rows(s.db, "external_operation_reconciliations")).length,
      0,
    );
    assert.equal((await loadJob(s.db, s.jobId)).phase, "uncertain");
    restore();
    s.posts.mine();
    await s.resume();
    assert.equal((await loadJob(s.db, s.jobId)).phase, "catalog_confirm");
    assert.equal(s.posts.broadcasts(), 1);
  } finally {
    Date.now = realNow;
  }
});

test("cron still recovers an unsent original operation after proof of absence", async (t) => {
  const s = await readyToPost(t);
  const client = s.posts.client;
  const send = client.sendRawTransaction.bind(client);
  client.sendRawTransaction = async () => {
    throw new Error("before_submission");
  };
  assert.equal(await s.start(), "uncertain");
  assert.equal(s.pending.length, 0);
  const original = await s.operation();
  const parked = JSON.parse((await loadJob(s.db, s.jobId)).progress_json);
  assert.equal(parked.executeErrorCode, "publication_pending");
  assert.equal(s.posts.broadcasts(), 0);
  client.sendRawTransaction = send;
  s.advance(60_000);
  await s.cron();
  assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
  assert.equal(s.posts.broadcasts(), 1);
  const posted = await s.operation();
  assert.equal(posted.request_hash, original.request_hash);
  assert.equal(posted.request_json, original.request_json);
  assert.equal(posted.prepared_json, original.prepared_json);
  assert.equal(posted.operation_id, original.operation_id);
  s.posts.mine();
  s.advance(2000);
  assert.equal(await s.deliver(s.pending.shift()!), "catalog_confirm");
  assert.equal(s.posts.broadcasts(), 1);
  assert.equal("executeErrorCode" in JSON.parse((await loadJob(s.db, s.jobId)).progress_json), false);
});

test("direct-path pre-send pin authorization failure recovers to publication without duplicate adds", async (t) => {
  const f = await reservationFixture();
  t.after(() => f.dispose());
  const { app, jobId } = await submit(f);
  const {
    ports,
    posts,
    managed,
    canonicalPorts,
    community: { db },
  } = app.f;
  const originalPinTransport = managed.service.pinTransport!;
  let ipfsAdds = 0;
  managed.service.pinTransport = async (request) => {
    if (new URL(request.url).pathname === "/api/v0/add") ipfsAdds++;
    return originalPinTransport(request);
  };
  const originalCanonicalConfig = canonicalPorts.currentConfiguration;
  let injectedAuthorizationFailure = false;
  canonicalPorts.currentConfiguration = async () => {
    const runningPin = await managed.db
      .prepare("SELECT operation_id FROM funded_pins WHERE state='running' LIMIT 1")
      .first<{ operation_id: string }>();
    if (runningPin && !injectedAuthorizationFailure) {
      injectedAuthorizationFailure = true;
      throw new Error("simulated_pre_send_canonical_outage");
    }
    return originalCanonicalConfig();
  };
  const managedResponses: ManagedResponseTrace[] = [];
  const originalManagedTransport = ports.managed.transport!;
  ports.managed.transport = async (request) => {
    const response = await originalManagedTransport(request);
    let error: string | null = null;
    let resultState: string | null = null;
    try {
      const parsed = (await response.clone().json()) as {
        error?: unknown;
        state?: unknown;
        result?: { state?: unknown };
      };
      if (typeof parsed.error === "string") error = parsed.error;
      if (typeof parsed.result?.state === "string") resultState = parsed.result.state;
      else if (typeof parsed.state === "string") resultState = parsed.state;
    } catch {
      // Ignore non-JSON body in diagnostic probe.
    }
    managedResponses.push({
      path: new URL(request.url).pathname,
      status: response.status,
      error,
      resultState,
    });
    return response;
  };
  const rounds: ReadyRoundTrace[] = [];
  try {
    for (let i = 0; i < 18; i++) {
      await f.recoverShared();
      for (let n = 0; n < 6 && f.wakes.length; n++) await f.deliverShared();
      posts.mine();
      const deliver = await app.deliver(jobId);
      const step = await loadJob(db, jobId);
      const meta = await db
        .withSession("first-primary")
        .prepare("SELECT error_code FROM publication_jobs WHERE job_id=?")
        .bind(jobId)
        .first<{ error_code: string | null }>();
      rounds.push({
        round: i + 1,
        deliver,
        phase: step.phase,
        errorCode: meta?.error_code ?? null,
      });
      assert.ok(
        deliver === "ack" || deliver === "retry",
        deliver === "ack" || deliver === "retry"
          ? undefined
          : await sanitizedReadyDiagnostics(f, app, jobId, step, rounds, managedResponses),
      );
      if (step.phase === "publication") break;
    }
  } finally {
    ports.managed.transport = originalManagedTransport;
    canonicalPorts.currentConfiguration = originalCanonicalConfig;
  }
  assert.equal(injectedAuthorizationFailure, true);
  const ready = await loadJob(db, jobId);
  assert.equal(
    ready.phase,
    "publication",
    ready.phase === "publication"
      ? undefined
      : await sanitizedReadyDiagnostics(f, app, jobId, ready, rounds, managedResponses),
  );
  assert.equal(posts.broadcasts(), 0);
  assert.equal(ipfsAdds, 3);
  assert.ok(
    (await rows(db, "external_operation_reconciliations")).length >= 1,
    "expected absence reconciliation proof before recovering pre-send pin failure",
  );
});

test("direct-path ambiguous failure after /api/v0/add dispatch never restores prepared or duplicates adds", async (t) => {
  const f = await reservationFixture();
  t.after(() => f.dispose());
  const { app, jobId } = await submit(f);
  const {
    posts,
    managed,
    community: { db },
  } = app.f;
  const originalPinTransport = managed.service.pinTransport!;
  /** How often each file was sent, by its own bytes. */
  const sent = new Map<string, number>();
  managed.service.pinTransport = async (request) => {
    if (new URL(request.url).pathname === "/api/v0/add") {
      const file = (await request.clone().formData()).get("file") as File;
      const audio = file.type === "audio/mpeg";
      const digest = Buffer.from(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())).toString("hex");
      const key = `${audio ? "audio" : "json"}:${digest}`;
      sent.set(key, (sent.get(key) ?? 0) + 1);
      // Every send of the audio is lost, so a second one could not hide.
      if (audio) throw new Error("simulated_ambiguous_post_dispatch_loss");
    }
    return originalPinTransport(request);
  };
  for (let i = 0; i < 6; i++) {
    await f.recoverShared();
    for (let n = 0; n < 6 && f.wakes.length; n++) await f.deliverShared();
    posts.mine();
    assert.equal(await app.deliver(jobId), "ack");
  }
  const job = await loadJob(db, jobId);
  assert.equal(job.phase, "uncertain");
  const pinStates = (
    await managed.db
      .prepare("SELECT state FROM funded_pins ORDER BY rowid")
      .all<{ state: string }>()
  ).results.map((r) => r.state);
  assert.ok(pinStates.includes("uncertain"));
  assert.equal(pinStates.includes("prepared"), false);
  // The audio failed ambiguously and was never sent again. The lyrics and the
  // manifest that names both go beside it, each with a single add of its own.
  assert.deepEqual([...sent.keys()].map((key) => key.split(":")[0]).sort(), ["audio", "json", "json"]);
  assert.deepEqual([...sent.values()], [1, 1, 1], "no file is sent twice");
  const posting = await db
    .prepare("SELECT prepared_json FROM external_operations WHERE job_id=? AND step='publication'")
    .bind(jobId)
    .first<{ prepared_json: string | null }>();
  // Its row is written when signing starts.
  assert.equal(posting, null, "nothing is signed");
  const before = [...sent];
  for (let i = 0; i < 3; i++) {
    await f.recoverShared();
    for (let n = 0; n < 6 && f.wakes.length; n++) await f.deliverShared();
    posts.mine();
    assert.equal(await app.deliver(jobId), "ack");
  }
  assert.deepEqual([...sent], before, "a later delivery sends nothing");
});
