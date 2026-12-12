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
import { reservationFixture } from "./recognition-reservation-fixture.ts";
import { drive, rows, submit } from "./recognition-reservation-helpers.ts";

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
  for (let i = 0; i < 18; i++) {
    if ((await drive(f, jobId, 0, 1)).phase === "publication") break;
  }
  const ready = await loadJob(db, jobId);
  assert.equal(ready.phase, "publication");
  assert.equal(posts.broadcasts(), 0);
  app.queue.length = 0;
  let now = Date.now() + 1000;
  ports.clock = { now: () => now };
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

test("a visible receipt above the confirmed head still waits for cron after the one quick check", async (t) => {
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
  assert.equal(s.pending.length, 0);
  client.getBlockNumber = head;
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
  assert.equal(s.posts.broadcasts(), 0);
  client.sendRawTransaction = send;
  s.advance(60_000);
  await s.cron();
  assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
  assert.equal(s.posts.broadcasts(), 1);
  const posted = await s.operation();
  assert.equal(posted.prepared_json, original.prepared_json);
  assert.equal(posted.operation_id, original.operation_id);
  s.posts.mine();
  s.advance(2000);
  assert.equal(await s.deliver(s.pending.shift()!), "catalog_confirm");
  assert.equal(s.posts.broadcasts(), 1);
});
