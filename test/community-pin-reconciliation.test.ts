import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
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

type PinRole = "audio" | "lyrics" | "post_manifest";

interface PinCounts {
  execute: Record<PinRole, number>;
  status: Record<PinRole, number>;
}

async function readyAtPhase(
  t: TestContext,
  targetPhase: "pin_audio",
) {
  const f = await reservationFixture();
  t.after(() => f.dispose());
  const { app, jobId, session } = await submit(f);
  const {
    ports,
    community: { db },
  } = app.f;
  for (let i = 0; i < 20; i++) {
    if ((await drive(f, jobId, 0, 1)).phase === targetPhase) break;
  }
  const ready = await loadJob(db, jobId);
  assert.equal(ready.phase, targetPhase);
  app.queue.length = 0;
  let now = Date.now() + 60_000;
  ports.clock = { now: () => now };
  const pending: (PublicationWakeMessage & { delay: number })[] = [];
  const jobs: PublicationWakeQueue = {
    async send(message, options) {
      pending.push({ ...message, delay: options?.delaySeconds ?? 0 });
    },
  };
  const counts: PinCounts = {
    execute: { audio: 0, lyrics: 0, post_manifest: 0 },
    status: { audio: 0, lyrics: 0, post_manifest: 0 },
  };
  const baseTransport = ports.release.client.transport!;
  let intercept:
    | ((
        kind: "execute" | "status",
        role: PinRole,
        request: Request,
        forward: () => Promise<Response>,
      ) => Promise<Response>)
    | null = null;
  ports.release.client.transport = async (request: Request) => {
    const path = new URL(request.url).pathname;
    const isStatus = path.endsWith("/pin/status");
    const isExecute = path.endsWith("/pin");
    if (!isStatus && !isExecute) return baseTransport(request);
    const envelope = JSON.parse(await request.clone().text()) as {
      body?: { role?: PinRole };
    };
    const role = envelope.body!.role!;
    const kind = isStatus ? "status" : "execute";
    counts[kind][role]++;
    const forward = () => baseTransport(request);
    return intercept ? intercept(kind, role, request, forward) : forward();
  };
  return {
    f,
    app,
    jobId,
    db,
    ports,
    jobs,
    pending,
    counts,
    setIntercept(fn: typeof intercept) {
      intercept = fn;
    },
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
    operation: async (step: "pin_audio" | "pin_lyrics" | "pin_manifest") => {
      const ops = (await rows(db, "external_operations")).filter(
        (r) => r.step === step,
      );
      assert.equal(ops.length, 1);
      return ops[0]!;
    },
  };
}

test("uncertain pin_audio reconciles via one bounded status-only wake without companion dispatch or re-execution", async (t) => {
  const s = await readyAtPhase(t, "pin_audio");
  s.setIntercept(async (kind, role, _req, forward) => {
    if (kind === "execute" && role === "audio") {
      await forward();
      throw new Error("simulated_pin_audio_timeout");
    }
    return forward();
  });
  assert.equal(await s.start(), "uncertain");
  const original = await s.operation("pin_audio");
  assert.equal(original.status, "uncertain");
  assert.equal(s.counts.execute.audio, 1);
  assert.equal(s.counts.status.audio, 0);
  const lyricsExecBeforeWake = s.counts.execute.lyrics;
  const parked = await loadJob(s.db, s.jobId);
  assert.deepEqual(s.pending, [
    { jobId: s.jobId, revision: parked.revision, delay: 2 },
  ]);

  const wake = s.pending.shift()!;
  s.advance(2000);
  await s.cron();
  assert.equal(s.pending.length, 0);

  s.setIntercept(null);
  await Promise.all([s.deliver(wake), s.deliver(wake)]);
  await s.deliver(wake);
  assert.equal((await loadJob(s.db, s.jobId)).phase, "pin_lyrics");
  assert.deepEqual(s.pending, [
    { jobId: s.jobId, revision: wake.revision! + 1, delay: 0 },
  ]);
  const confirmed = await s.operation("pin_audio");
  assert.equal(confirmed.operation_id, original.operation_id);
  assert.equal(confirmed.request_hash, original.request_hash);
  assert.equal(confirmed.prepared_json, original.prepared_json);
  assert.equal(confirmed.status, "confirmed");
  assert.equal(s.counts.execute.audio, 1);
  assert.equal(s.counts.status.audio, 1);
  assert.equal(s.counts.execute.lyrics, lyricsExecBeforeWake);
});

test("both uncertain audio and absent companion lyrics do not trigger a new lyrics pin on fast handoff", async (t) => {
  const s = await readyAtPhase(t, "pin_audio");
  s.setIntercept(async (kind, role, _req, forward) => {
    if (kind === "execute" && role === "audio") {
      await forward();
      throw new Error("simulated_pin_audio_timeout");
    }
    if (kind === "execute" && role === "lyrics") {
      throw new Error("simulated_lyrics_lost_before_service");
    }
    return forward();
  });
  assert.equal(await s.start(), "uncertain");
  assert.equal((await s.operation("pin_audio")).status, "uncertain");
  assert.equal((await s.operation("pin_lyrics")).status, "uncertain");
  assert.equal(s.counts.execute.audio, 1);
  assert.equal(s.counts.execute.lyrics, 1);
  assert.equal(s.pending.length, 1);

  s.setIntercept(null);
  s.advance(2000);
  assert.equal(await s.deliver(s.pending.shift()!), "pin_lyrics");
  assert.equal(s.counts.execute.audio, 1);
  assert.equal(s.counts.status.audio, 1);
  assert.equal(s.counts.execute.lyrics, 1);
  assert.equal(s.pending.length, 1);
  assert.equal(s.pending[0]!.delay, 0);

  // Fast handoff to pin_lyrics sees remote absent: must NOT execute a new pin.
  assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
  assert.equal(s.counts.status.lyrics, 1);
  assert.equal(s.counts.execute.lyrics, 1);
  assert.equal(s.pending.length, 0);
  assert.equal(
    (await rows(s.db, "external_operation_reconciliations")).length,
    0,
  );

  // Normal cron recovery later observes absent and completes lyrics once.
  s.advance(60_000);
  await s.cron();
  assert.equal(s.pending.length, 1);
  assert.equal(await s.deliver(s.pending.shift()!), "pin_manifest");
  assert.equal(s.counts.execute.lyrics, 2);
  assert.equal((await s.operation("pin_lyrics")).status, "confirmed");
});

test("still-pending companion pin_lyrics on normal handoff gets one bounded status-only wake", async (t) => {
  const s = await readyAtPhase(t, "pin_audio");
  let firstLyricsStatusPending = true;
  s.setIntercept(async (kind, role, _req, forward) => {
    if (kind === "execute" && role === "lyrics") {
      await forward();
      throw new Error("simulated_lyrics_timeout");
    }
    if (kind === "status" && role === "lyrics" && firstLyricsStatusPending) {
      firstLyricsStatusPending = false;
      return Response.json({ error: "pending" }, { status: 503 });
    }
    return forward();
  });
  assert.equal(await s.start(), "pin_lyrics");
  assert.equal((await s.operation("pin_audio")).status, "confirmed");
  const originalLyrics = await s.operation("pin_lyrics");
  assert.equal(originalLyrics.status, "uncertain");
  assert.equal(s.pending.length, 1);
  assert.equal(s.pending[0]!.delay, 0);

  // Normal handoff reconciles pin_lyrics, gets 503/unknown, parks with one delayed status wake.
  assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
  assert.equal(s.counts.execute.lyrics, 1);
  assert.equal(s.counts.status.lyrics, 1);
  const parked = await loadJob(s.db, s.jobId);
  assert.deepEqual(s.pending, [
    { jobId: s.jobId, revision: parked.revision, delay: 2 },
  ]);

  s.advance(2000);
  assert.equal(await s.deliver(s.pending.shift()!), "pin_manifest");
  const confirmed = await s.operation("pin_lyrics");
  assert.equal(confirmed.operation_id, originalLyrics.operation_id);
  assert.equal(confirmed.request_hash, originalLyrics.request_hash);
  assert.equal(confirmed.prepared_json, originalLyrics.prepared_json);
  assert.equal(confirmed.status, "confirmed");
  assert.equal(s.counts.execute.lyrics, 1);
  assert.equal(s.counts.status.lyrics, 2);
});

test("uncertain companion pin_manifest reconciles via one bounded status-only wake and proves original receipt", async (t) => {
  const s = await readyAtPhase(t, "pin_audio");
  let firstManifestStatusPending = true;
  s.setIntercept(async (kind, role, _req, forward) => {
    if (kind === "execute" && role === "post_manifest") {
      await forward();
      throw new Error("simulated_manifest_timeout");
    }
    if (kind === "status" && role === "post_manifest" && firstManifestStatusPending) {
      firstManifestStatusPending = false;
      return Response.json({ error: "pending" }, { status: 503 });
    }
    return forward();
  });
  assert.equal(await s.start(), "pin_lyrics");
  const original = await s.operation("pin_manifest");
  assert.equal(original.status, "uncertain");
  assert.equal(await s.deliver(s.pending.shift()!), "pin_manifest");
  assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
  assert.equal(s.counts.execute.post_manifest, 1);
  assert.equal(s.counts.status.post_manifest, 1);
  const parked = await loadJob(s.db, s.jobId);
  assert.deepEqual(s.pending, [
    { jobId: s.jobId, revision: parked.revision, delay: 2 },
  ]);

  s.setIntercept(null);
  s.advance(2000);
  assert.equal(await s.deliver(s.pending.shift()!), "publication");
  const confirmed = await s.operation("pin_manifest");
  assert.equal(confirmed.operation_id, original.operation_id);
  assert.equal(confirmed.request_hash, original.request_hash);
  assert.equal(confirmed.prepared_json, original.prepared_json);
  assert.equal(confirmed.status, "confirmed");
  assert.equal(s.counts.execute.post_manifest, 1);
  assert.equal(s.counts.status.post_manifest, 2);
});

test("a manifest lost before the service is only asked about on the fast handoff, then pinned once in its own step", async (t) => {
  // With the lyrics already confirmed, and with their answer lost as well.
  for (const lyricsAnswerLost of [false, true]) {
    const s = await readyAtPhase(t, "pin_audio");
    s.setIntercept(async (kind, role, _req, forward) => {
      if (kind !== "execute") return forward();
      if (role === "post_manifest") throw new Error("simulated_manifest_lost_before_service");
      const answer = await forward();
      if (role === "audio" || lyricsAnswerLost) throw new Error("simulated_lost_answer");
      return answer;
    });
    assert.equal(await s.start(), "uncertain");
    assert.equal((await s.operation("pin_lyrics")).status, lyricsAnswerLost ? "uncertain" : "confirmed");
    assert.equal((await s.operation("pin_manifest")).status, "uncertain");
    s.setIntercept(null);
    s.advance(2000);
    for (const phase of ["pin_lyrics", "pin_manifest", "uncertain"]) {
      assert.equal(await s.deliver(s.pending.shift()!), phase);
      assert.deepEqual(s.counts.execute, { audio: 1, lyrics: 1, post_manifest: 1 }, "nothing is sent again");
    }
    assert.equal(s.counts.status.post_manifest, 1);
    assert.equal(s.pending.length, 0);
    assert.equal((await rows(s.db, "external_operation_reconciliations")).length, 0);

    // Normal cron recovery later observes absent and pins the manifest once.
    s.advance(60_000);
    await s.cron();
    assert.equal(s.pending.length, 1);
    assert.equal(await s.deliver(s.pending.shift()!), "publication");
    assert.deepEqual(s.counts.execute, { audio: 1, lyrics: 1, post_manifest: 2 });
    assert.equal((await s.operation("pin_manifest")).status, "confirmed");
  }
});

test("status-only pin wakes never re-execute, stop at absence or mutation, and stay bounded while unknown", async (t) => {
  // Absent on status-only wake converts to unknown, schedules no second fast wake, and normal cron recovers later.
  {
    const s = await readyAtPhase(t, "pin_audio");
    s.setIntercept(async (kind, role, _req, forward) => {
      if (kind === "execute" && role === "audio") {
        throw new Error("simulated_lost_before_service");
      }
      return forward();
    });
    assert.equal(await s.start(), "uncertain");
    assert.equal(s.pending.length, 1);
    assert.equal(s.pending[0]!.delay, 2);

    s.setIntercept(null);
    s.advance(2000);
    assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
    assert.equal(s.counts.execute.audio, 1);
    assert.equal(s.counts.status.audio, 1);
    assert.equal(s.pending.length, 0);
    assert.equal(
      (await rows(s.db, "external_operation_reconciliations")).length,
      0,
    );

    // Normal cron recovery observes absent and retries once.
    s.advance(60_000);
    await s.cron();
    assert.equal(s.pending.length, 1);
    assert.equal(await s.deliver(s.pending.shift()!), "pin_lyrics");
    assert.equal(s.counts.execute.audio, 2);
  }

  // Invalid pinCheck marker and mutated operation row both fail closed without executing.
  {
    const s = await readyAtPhase(t, "pin_audio");
    s.setIntercept(async (kind, role, _req, forward) => {
      if (kind === "execute" && role === "audio") {
        await forward();
        throw new Error("simulated_pin_audio_timeout");
      }
      return forward();
    });
    assert.equal(await s.start(), "uncertain");
    const wake = s.pending.shift()!;
    const parked = await loadJob(s.db, s.jobId);
    const original = await s.operation("pin_audio");

    await s.db
      .prepare("UPDATE publication_jobs SET progress_json=? WHERE job_id=?")
      .bind(
        JSON.stringify({
          ...JSON.parse(parked.progress_json),
          pinCheck: { step: "publication", binding: 123, revision: "bad" },
        }),
        s.jobId,
      )
      .run();
    s.setIntercept(null);
    s.advance(2000);
    await assert.rejects(s.deliver(wake), /invalid_pin_check/);
    assert.equal(s.counts.execute.audio, 1);
    assert.equal(s.counts.status.audio, 0);
    assert.equal(s.pending.length, 0);

    await s.db
      .prepare(
        "UPDATE publication_jobs SET phase='uncertain',error_code='external_result_uncertain',progress_json=?,lease_token=NULL,lease_until=0,due_at=0 WHERE job_id=?",
      )
      .bind(parked.progress_json, s.jobId)
      .run();
    await s.db
      .prepare(
        "UPDATE external_operations SET prepared_json=? WHERE operation_id=?",
      )
      .bind(
        JSON.stringify({
          replay: {
            kind: "provider_idempotency",
            provider: "pirate-managed-release/1",
            key: original.operation_id,
          },
          payload: { grantHash: "0x" + "ff".repeat(32) },
        }),
        original.operation_id,
      )
      .run();

    assert.equal(await s.deliver(wake), "uncertain");
    assert.equal(s.counts.execute.audio, 1);
    assert.equal(s.counts.status.audio, 0);
    assert.equal(s.pending.length, 0);
  }

  // Four status-only checks while the service answers 503, then cron: still unknown, malformed and refused replies all fail closed with no execute and no further fast wake.
  {
    const s = await readyAtPhase(t, "pin_audio");
    let statusMode: "503" | "malformed" | "refused" = "503";
    s.setIntercept(async (kind, role, _req, forward) => {
      if (kind === "execute" && role === "audio") {
        await forward();
        throw new Error("simulated_pin_audio_timeout");
      }
      if (kind === "status" && role === "audio") {
        if (statusMode === "503") {
          return Response.json({ error: "temporary_outage" }, { status: 503 });
        }
        if (statusMode === "malformed") {
          return Response.json({
            schema: "pirate.managed-release-operation/1",
            operationId: "wrong-operation-id",
            grantSha256: "wrong-grant",
            result: { state: "confirmed" },
          });
        }
        return Response.json(
          { error: "funding_cap_exhausted" },
          { status: 403 },
        );
      }
      return forward();
    });
    assert.equal(await s.start(), "uncertain");
    assert.equal(s.pending.length, 1);

    const delays: number[] = [];
    while (s.pending.length) {
      const wake = s.pending.shift()!;
      delays.push(wake.delay);
      s.advance(wake.delay * 1000);
      assert.equal(await s.deliver(wake), "uncertain");
    }
    assert.deepEqual(delays, [2, 3, 5, 10]);
    assert.equal(s.counts.execute.audio, 1);
    assert.equal(s.counts.status.audio, 4);

    // Cron tick still sees 503/unknown: must not execute or start another chain.
    s.advance(60_000);
    await s.cron();
    assert.equal(s.pending.length, 1);
    assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
    assert.equal(s.counts.execute.audio, 1);
    assert.equal(s.counts.status.audio, 5);
    assert.equal(s.pending.length, 0);

    // Malformed status reply fails closed without executing or scheduling a fast wake.
    statusMode = "malformed";
    s.advance(60_000);
    await s.cron();
    assert.equal(s.pending.length, 1);
    assert.equal(await s.deliver(s.pending.shift()!), "uncertain");
    assert.equal(s.counts.execute.audio, 1);
    assert.equal(s.counts.status.audio, 6);
    assert.equal(s.pending.length, 0);

    // Definite owner budget refusal settles as held with no execute and no wake.
    statusMode = "refused";
    s.advance(60_000);
    await s.cron();
    assert.equal(s.pending.length, 1);
    assert.equal(await s.deliver(s.pending.shift()!), "held");
    assert.equal((await loadJob(s.db, s.jobId)).phase, "held");
    assert.equal(s.counts.execute.audio, 1);
    assert.equal(s.counts.status.audio, 7);
    assert.equal(s.pending.length, 0);
  }
});

test("failed enqueue, crash before enqueue, and simultaneous manual resume or cron stay status-only at the parked revision", async (t) => {
  // Failed enqueue releases due_at for immediate cron recovery, still status-only.
  {
    const s = await readyAtPhase(t, "pin_audio");
    s.setIntercept(async (kind, role, _req, forward) => {
      if (kind === "execute" && role === "audio") {
        await forward();
        throw new Error("simulated_pin_audio_timeout");
      }
      return forward();
    });
    const realSend = s.jobs.send;
    s.jobs.send = async () => {
      throw new Error("queue_unavailable");
    };
    await assert.rejects(s.start(), /queue_unavailable/);
    s.jobs.send = realSend;
    s.setIntercept(null);
    await s.cron();
    assert.equal(s.pending.length, 1);
    assert.equal(await s.deliver(s.pending.shift()!), "pin_lyrics");
    assert.equal(s.counts.execute.audio, 1);
    assert.equal(s.counts.status.audio, 1);
  }

  // Crash right after parkJob commits uncertainty: manual resume at parked revision is still status-only even on absent.
  {
    const s = await readyAtPhase(t, "pin_audio");
    s.setIntercept(async (kind, role, _req, forward) => {
      if (kind === "execute" && role === "audio") {
        throw new Error("simulated_lost_before_service");
      }
      return forward();
    });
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

    s.setIntercept(null);
    await s.resume();
    assert.equal((await loadJob(s.db, s.jobId)).phase, "uncertain");
    assert.equal(s.counts.execute.audio, 1);
    assert.equal(s.counts.status.audio, 1);
    assert.equal(
      (await rows(s.db, "external_operation_reconciliations")).length,
      0,
    );

    // Subsequent manual resume after parked revision advances runs normal recovery.
    await s.resume();
    assert.equal((await loadJob(s.db, s.jobId)).phase, "pin_lyrics");
    assert.equal(s.counts.execute.audio, 2);
  }
});
