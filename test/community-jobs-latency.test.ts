import assert from "node:assert/strict";
import test from "node:test";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import {
  recoverCommunityJobs,
  runCommunityJob,
} from "../services/community-jobs.ts";
import {
  communityQueue,
  communityScheduled,
  type CommunityDependencies,
  type CommunityEnv,
} from "../services/community-application.ts";
import type { FirstSongDriverPorts } from "../services/first-song-driver.ts";
import type { Web2CommunityConfig } from "../packages/community/web2-config-manifest.ts";
import type { Web2CommunityDeploymentProfile } from "../services/community-deployment-profile.ts";
import {
  originalOperationId,
  reservationId,
  type RecognitionProfile,
} from "../packages/recognition/intent.ts";
import { readCanonicalIntent } from "../packages/recognition/canonical-intent.ts";
import { signReservation } from "../packages/recognition/reservation-receipt.ts";
import { catalogCommunityFixture } from "./fixtures/recognition-community.ts";
import {
  reserveOwnerSubmission,
  sealSubmission,
} from "../packages/community/submissions.ts";
import { uploadAudio } from "../packages/community/uploads.ts";
import { reserveStem, uploadStem } from "../packages/community/stems.ts";
import { privateKeyToAccount } from "viem/accounts";
import { sha256 } from "viem";

test("communityQueue does not double-fetch freshAuthority on Web2 single-message wakes", async () => {
  const communityId = ("0x" + "11".repeat(32)) as `0x${string}`;
  const origin = "https://queue-latency.example";
  const deployment: Web2CommunityDeploymentProfile = {
    schema: "pirate.community-deployment/2",
    origin,
    name: "Queue Latency",
    planId: "plan-1",
    postingPeriod: "period-1",
    rpcUrl: "http://127.0.0.1:8545",
    ipfsGateways: ["https://ipfs.filebase.io"],
    managedOrigin: "https://managed.example",
    directoryProfile: {
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: "0x1111111111111111111111111111111111111111",
      directoryCodeHash: ("0x" + "22".repeat(32)) as `0x${string}`,
      directoryAbiSha256: ("0x" + "33".repeat(32)) as `0x${string}`,
      sourceCommit: "0".repeat(40),
      deploymentBlock: "1",
      communityKey: ("0x" + "44".repeat(32)) as `0x${string}`,
      communityId,
      installationId: ("0x" + "55".repeat(32)) as `0x${string}`,
    },
    posts: {
      address: "0x6666666666666666666666666666666666666666",
      runtimeCodeHash: ("0x" + "77".repeat(32)) as `0x${string}`,
      deploymentBlock: "1",
    },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  };
  const config: Web2CommunityConfig = {
    schema: "pirate.community-config/4",
    chainId: 6343,
    directory: deployment.directoryProfile.directory,
    communityKey: deployment.directoryProfile.communityKey,
    communityId,
    installationId: deployment.directoryProfile.installationId,
    configurationRevision: 1,
    postsContract: deployment.posts.address,
    controller: "0x3333333333333333333333333333333333333333",
    publisher: "0x4444444444444444444444444444444444444444",
    operatorPayments: "0x0000000000000000000000000000000000000000",
    learningRecords: "0x0000000000000000000000000000000000000000",
    app: { label: "queue-latency", origin },
    feed: { endpoint: `${origin}/api/feed`, signingKeyId: "k1" },
    policies: {
      admission: {
        version: CATALOG_OWNER_POLICY_VERSION,
        sha256: CATALOG_OWNER_POLICY_HASH,
      },
      moderationSigner: "0x5555555555555555555555555555555555555555",
    },
    publisherRevocations: [],
  };

  const sqlite = openSqliteD1(":memory:");
  await sqlite.exec(`
    CREATE TABLE publication_jobs (
      job_id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      authority_json TEXT NOT NULL,
      phase TEXT NOT NULL,
      progress_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      due_at INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT,
      lease_until INTEGER NOT NULL DEFAULT 0,
      error_code TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  await sqlite
    .prepare(
      `INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,progress_json,revision)
       VALUES(?,?,?,?,?,?,?)`,
    )
    .bind(
      "publication:done-job",
      "sub-1",
      "0x" + "aa".repeat(32),
      JSON.stringify({ policy: config.policies.admission }),
      "published",
      "{}",
      1,
    )
    .run();

  let freshReads = 0;
  let acked = 0;
  const ports: CommunityDependencies = {
    deployment,
    async configuration() {
      return config;
    },
    async freshConfiguration() {
      freshReads++;
      return config;
    },
    releaseRuntime() {
      return {
        db: sqlite as unknown as D1Database,
      } as FirstSongDriverPorts;
    },
    async verifyLogin() {
      return false;
    },
    async creatorHealth() {
      return false;
    },
  };
  const env = {
    DB: sqlite as unknown as D1Database,
    JOBS: { async send() {} },
  } as unknown as CommunityEnv;

  try {
    await communityQueue(
      {
        messages: [
          {
            body: { jobId: "publication:done-job" },
            ack() {
              acked++;
            },
            retry() {
              throw new Error("unexpected_retry");
            },
          } as unknown as Message<{ jobId: string }>,
        ],
      },
      env,
      ports,
    );
    assert.equal(acked, 1);
    assert.equal(
      freshReads,
      1,
      `expected exactly 1 freshAuthority read for a 1-message Web2 queue batch, got ${freshReads}`,
    );
  } finally {
    sqlite.close();
  }
});

test("runCommunityJob schedules immediate handoff on phase advance and faster initial wakes on catalog_pending", async () => {
  const { nextJobWakeDelay } = await import("../services/community-jobs.ts");
  // Advancing from one publication step to the next hands off immediately (0s delay)
  assert.equal(nextJobWakeDelay("catalog_reserve", "pin_audio", null, true), 0);
  assert.equal(nextJobWakeDelay("pin_audio", "pin_lyrics", null, true), 0);
  assert.equal(nextJobWakeDelay("pin_lyrics", "pin_manifest", null, true), 0);
  assert.equal(nextJobWakeDelay("pin_manifest", "publication", null, true), 0);
  assert.equal(nextJobWakeDelay("publication", "catalog_confirm", null, true), 0);
  // A losing wake that did not acquire a lease terminates immediately instead of multiplying chains
  assert.equal(nextJobWakeDelay("pin_audio", "pin_audio", null, false), null);
  assert.equal(nextJobWakeDelay("catalog_reserve", "uncertain", "catalog_pending", false), null);
  // Initial catalog checks follow the recognition service's quick checks.
  assert.equal(nextJobWakeDelay("catalog_reserve", "uncertain", "catalog_pending", true), 5);
  assert.equal(nextJobWakeDelay("catalog_confirm", "uncertain", "catalog_pending", true), 5);
  // The early cadence is bounded by parks across the whole job.
  assert.equal(nextJobWakeDelay("catalog_reserve", "uncertain", "catalog_pending", true, 11), 5);
  assert.equal(nextJobWakeDelay("catalog_reserve", "uncertain", "catalog_pending", true, 12), 15);
  assert.equal(nextJobWakeDelay("catalog_confirm", "uncertain", "catalog_pending", true, 11), 5);
  assert.equal(nextJobWakeDelay("catalog_confirm", "uncertain", "catalog_pending", true, 12), 15);
  // A generic failure code alone never qualifies for a receipt check.
  assert.equal(nextJobWakeDelay("publication", "uncertain", "external_result_uncertain", true), null);
  assert.equal(nextJobWakeDelay("pin_audio", "uncertain", "external_result_uncertain", true), null);
  // Terminal phases schedule nothing
  assert.equal(nextJobWakeDelay("catalog_confirm", "published", null, true), null);
  assert.equal(nextJobWakeDelay("catalog_reserve", "held", "recognition_match", true), null);
  assert.equal(nextJobWakeDelay("catalog_reserve", "failed", "rejected", true), null);
});

test("catalog_pending wake chains do not multiply across scheduled ticks, duplicate/overlapping deliveries, or lost wake recovery, and advance once ready", async () => {
  const signer = privateKeyToAccount(`0x${"74".repeat(32)}`);
  const namespace = hashText("wake-idempotence-catalog");
  const publicProfile = {
    schema: "pirate.recognition-profile/1" as const,
    namespace,
    origin: "https://recognition.example",
    signer: signer.address.toLowerCase(),
    providerBindingSha256: hashText("binding"),
  };
  const recognition: RecognitionProfile = {
    ...publicProfile,
    sha256: hashJson(publicProfile),
  };
  let providerPolls: number = 0;
  let recognitionReady = false;
  let readyJobId: string | null = null;
  let f!: Awaited<ReturnType<typeof catalogCommunityFixture>>;
  f = await catalogCommunityFixture(
    recognition,
    async (request) => {
      providerPolls++;
      if (recognitionReady && readyJobId) {
        const wire = JSON.parse(await request.text()) as Record<string, unknown>;
        const { intent } = await readCanonicalIntent(f.canonicalPorts, readyJobId);
        const issuedAt = Math.floor(Date.now() / 1000);
        const receipt = await signReservation(signer, {
          schema: "pirate.recognition-reservation-receipt/1",
          purpose: "accepted_intent",
          namespace: recognition.namespace,
          profileSha256: recognition.sha256,
          communityId: intent.communityId,
          configurationRevision: intent.configurationRevision,
          requestSha256: hashJson(wire),
          intentSha256: hashJson(intent),
          reservationId: reservationId(intent),
          recordingId: "0x" + "cc".repeat(32),
          state: "ready",
          recordingState: "ready",
          postingSha256: null,
          publicationSha256: null,
          issuedAt,
          expiresAt: issuedAt + 45,
        });
        return Response.json({ receipt });
      }
      return Response.json({ error: "catalog_pending" }, { status: 503 });
    },
  );
  try {
    let now = Date.now() + 10_000;
    await f.community.db
      .prepare(
        "INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)",
      )
      .bind(f.session.binding_id, f.session.account_id, f.session.wallet, now)
      .run();
    const ports: FirstSongDriverPorts = {
      ...f.ports,
      clock: { now: () => now },
    };
    const row = await reserveOwnerSubmission(
      f.community.db,
      f.session,
      f.profile,
      f.authorization,
      {
        title: "Wake Idempotence Song",
        language: "en",
        lyrics: f.managed.lyrics,
        original: true,
        acceptedPolicy: CATALOG_OWNER_POLICY_VERSION,
        rating: "general",
        terms: { revision: 1, allowsDerivatives: false },
        audioSha256: sha256(f.managed.audio),
        audioBytes: f.managed.audio.length,
      },
      "wake-idempotence-key-1234",
      now,
    );
    await uploadAudio(
      f.community.db,
      f.community.media,
      f.session.account_id,
      row.submission_id,
      new Request(f.configuration.app.origin + "/api/uploads/audio", {
        method: "PUT",
        headers: { "content-type": "audio/mpeg" },
        body: f.managed.audio,
      }),
    );
    for (const slot of ["instrumental", "vocals"] as const) {
      await reserveStem(
        f.community.db,
        f.session.account_id,
        row.submission_id,
        slot,
        { sha256: sha256(f.managed.audio), byteLength: f.managed.audio.length },
      );
      await uploadStem(
        f.community.db,
        f.community.media,
        f.session.account_id,
        row.submission_id,
        slot,
        new Request(f.configuration.app.origin + "/fixture", {
          method: "PUT",
          headers: { "content-type": "audio/mpeg" },
          body: f.managed.audio,
        }),
      );
    }
    const sealed = await sealSubmission(
      f.community.db,
      f.community.media,
      f.session,
      f.profile,
      row.submission_id,
      now,
      f.authorization,
    );

    interface ScheduledWake {
      jobId: string;
      revision?: number;
      deliverAt: number;
    }
    const pending: ScheduledWake[] = [];
    const jobs = {
      async send(
        msg: { jobId: string; revision?: number },
        options?: QueueSendOptions,
      ) {
        pending.push({
          jobId: msg.jobId,
          revision: msg.revision,
          deliverAt: now + (options?.delaySeconds ?? 0) * 1000,
        });
      },
    };

    // Initial run moves job into uncertain / catalog_pending with one 5s wake carrying revision
    const firstPhase = await runCommunityJob(ports, jobs, sealed.jobId);
    assert.equal(firstPhase, "uncertain");
    assert.equal(pending.length, 1, "initial catalog_pending park should enqueue 1 wake");
    assert.equal(pending[0]!.revision, 1);
    assert.equal(providerPolls, 1);

    const drainDue = async () => {
      while (true) {
        const idx = pending.findIndex((item) => item.deliverAt <= now);
        if (idx < 0) break;
        const [item] = pending.splice(idx, 1);
        await runCommunityJob(ports, jobs, item!.jobId, item!.revision);
      }
    };

    // Twelve early checks, then the original 15s cadence. Competing deliveries
    // during both intervals must leave one chain with the same total budget.
    for (let tick = 1; tick <= 4; tick++) {
      const pollsAtStart: number = providerPolls;
      const delays: number[] =
        tick === 1 ? Array(12).fill(5) : [15, 15, 15, 15];
      for (const [step, delay] of delays.entries()) {
        now += delay * 1000;
        assert.equal(pending[0]!.deliverAt, now);
        if (tick <= 2 && step === 0) {
          const [orig] = pending.splice(0, 1);
          assert.ok(orig);
          const dup = { ...orig };
          // Overlapping simultaneous delivery of the same wake
          await Promise.all([
            runCommunityJob(ports, jobs, orig.jobId, orig.revision),
            runCommunityJob(ports, jobs, dup.jobId, dup.revision),
          ]);
          // Sequential duplicate arriving shortly after the winner already parked
          await runCommunityJob(ports, jobs, dup.jobId, dup.revision);
        } else {
          await drainDue();
        }
      }
      await recoverCommunityJobs(f.community.db, jobs, now);
      await drainDue();
      assert.equal(
        pending.length,
        1,
        `expected exactly 1 outstanding wake after cron tick ${tick}, got ${pending.length}`,
      );
      assert.equal(
        providerPolls - pollsAtStart,
        delays.length,
        `expected one effective poll per wake during 60s tick ${tick}`,
      );
    }

    // Simulate a lost/dropped queue wake (or crash before send):
    const droppedWake = pending.splice(0, 1)[0]!;
    assert.equal(pending.length, 0);
    // Before grace window expires (30s): cron emits nothing
    await recoverCommunityJobs(f.community.db, jobs, now + 30_000);
    assert.equal(pending.length, 0);
    // Past grace window (60s): cron recovers the dropped chain once
    now += 60_000;
    await recoverCommunityJobs(f.community.db, jobs, now);
    assert.equal(pending.length, 1);
    const pollsBeforeRecovery = providerPolls;
    await drainDue();
    assert.equal(providerPolls, pollsBeforeRecovery + 1);
    assert.equal(pending.length, 1);

    // Late arrival of the earlier dropped wake (stale revision) is a complete no-op
    const pollsBeforeLate = providerPolls;
    await runCommunityJob(ports, jobs, droppedWake.jobId, droppedWake.revision);
    assert.equal(providerPolls, pollsBeforeLate, "stale dropped wake must not poll provider");
    assert.equal(pending.length, 1, "stale dropped wake must not enqueue a second chain");

    // Simulate queue send failure: due_at is released immediately so cron recovers next tick
    const nextWake = pending.splice(0, 1)[0]!;
    now = nextWake.deliverAt;
    await assert.rejects(
      runCommunityJob(
        ports,
        {
          async send() {
            throw new Error("simulated_queue_outage");
          },
        },
        nextWake.jobId,
        nextWake.revision,
      ),
      /simulated_queue_outage/,
    );
    await recoverCommunityJobs(f.community.db, jobs, now);
    assert.equal(pending.length, 1, "failed wake send must leave job immediately recoverable by cron");

    // Eventual ready: once recognition returns a signed ready receipt, the next
    // wake reconciles once, advances into pin_audio, and hands off immediately (0s delay).
    const { intent } = await readCanonicalIntent(f.canonicalPorts, sealed.jobId);
    await f.canonicalPorts.authorizeRecognition(originalOperationId(reservationId(intent)), hashJson(intent));
    recognitionReady = true;
    readyJobId = sealed.jobId;
    const readyWake = pending.splice(0, 1)[0]!;
    const pollsBeforeReady = providerPolls;
    const readyPhase = await runCommunityJob(
      ports,
      jobs,
      readyWake.jobId,
      readyWake.revision,
    );
    assert.equal(readyPhase, "pin_audio");
    assert.equal(
      providerPolls,
      pollsBeforeReady + 2,
      "ready wake reconciles and validates once with recognition before advancing",
    );
    assert.equal(pending.length, 1, "phase advance schedules 1 immediate handoff wake");
    assert.equal(pending[0]!.deliverAt, now, "phase advance handoff delay must be 0s");
  } finally {
    await f.dispose();
  }
});

test("paused duplicate wakes cannot resume, lease, or schedule past their expected revision, while unversioned entry still works", async () => {
  const signer = privateKeyToAccount(`0x${"75".repeat(32)}`);
  const namespace = hashText("wake-interleaving-catalog");
  const publicProfile = {
    schema: "pirate.recognition-profile/1" as const,
    namespace,
    origin: "https://recognition.example",
    signer: signer.address.toLowerCase(),
    providerBindingSha256: hashText("binding-interleaving"),
  };
  const recognition: RecognitionProfile = {
    ...publicProfile,
    sha256: hashJson(publicProfile),
  };
  let providerPolls: number = 0;
  let recognitionReady = false;
  let readyJobId: string | null = null;
  let f!: Awaited<ReturnType<typeof catalogCommunityFixture>>;
  f = await catalogCommunityFixture(recognition, async (request) => {
    providerPolls++;
    if (recognitionReady && readyJobId) {
      const wire = JSON.parse(await request.text()) as Record<string, unknown>;
      const { intent } = await readCanonicalIntent(f.canonicalPorts, readyJobId);
      const issuedAt = Math.floor(Date.now() / 1000);
      const receipt = await signReservation(signer, {
        schema: "pirate.recognition-reservation-receipt/1",
        purpose: "accepted_intent",
        namespace: recognition.namespace,
        profileSha256: recognition.sha256,
        communityId: intent.communityId,
        configurationRevision: intent.configurationRevision,
        requestSha256: hashJson(wire),
        intentSha256: hashJson(intent),
        reservationId: reservationId(intent),
        recordingId: "0x" + "dd".repeat(32),
        state: "ready",
        recordingState: "ready",
        postingSha256: null,
        publicationSha256: null,
        issuedAt,
        expiresAt: issuedAt + 45,
      });
      return Response.json({ receipt });
    }
    return Response.json({ error: "catalog_pending" }, { status: 503 });
  });
  try {
    let now = Date.now() + 10_000;
    await f.community.db
      .prepare(
        "INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES(?,?,'moss',6343,?,?)",
      )
      .bind(f.session.binding_id, f.session.account_id, f.session.wallet, now)
      .run();
    const ports: FirstSongDriverPorts = {
      ...f.ports,
      clock: { now: () => now },
    };
    const row = await reserveOwnerSubmission(
      f.community.db,
      f.session,
      f.profile,
      f.authorization,
      {
        title: "Interleaving Wake Song",
        language: "en",
        lyrics: f.managed.lyrics,
        original: true,
        acceptedPolicy: CATALOG_OWNER_POLICY_VERSION,
        rating: "general",
        terms: { revision: 1, allowsDerivatives: false },
        audioSha256: sha256(f.managed.audio),
        audioBytes: f.managed.audio.length,
      },
      "interleaving-wake-key-1234",
      now,
    );
    await uploadAudio(
      f.community.db,
      f.community.media,
      f.session.account_id,
      row.submission_id,
      new Request(f.configuration.app.origin + "/api/uploads/audio", {
        method: "PUT",
        headers: { "content-type": "audio/mpeg" },
        body: f.managed.audio,
      }),
    );
    for (const slot of ["instrumental", "vocals"] as const) {
      await reserveStem(
        f.community.db,
        f.session.account_id,
        row.submission_id,
        slot,
        { sha256: sha256(f.managed.audio), byteLength: f.managed.audio.length },
      );
      await uploadStem(
        f.community.db,
        f.community.media,
        f.session.account_id,
        row.submission_id,
        slot,
        new Request(f.configuration.app.origin + "/fixture", {
          method: "PUT",
          headers: { "content-type": "audio/mpeg" },
          body: f.managed.audio,
        }),
      );
    }
    const sealed = await sealSubmission(
      f.community.db,
      f.community.media,
      f.session,
      f.profile,
      row.submission_id,
      now,
      f.authorization,
    );

    const pending: Array<{
      jobId: string;
      revision?: number;
      deliverAt: number;
    }> = [];
    const jobs = {
      async send(
        msg: { jobId: string; revision?: number },
        options?: QueueSendOptions,
      ) {
        pending.push({
          jobId: msg.jobId,
          revision: msg.revision,
          deliverAt: now + (options?.delaySeconds ?? 0) * 1000,
        });
      },
    };

    const interceptOnce = (
      baseDb: D1Database,
      matchSql: string,
      method: "first" | "run",
    ) => {
      let armed = true;
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const wrap = <T extends object>(target: T): T =>
        new Proxy(target, {
          get(obj, prop) {
            if (prop === "withSession") {
              return (...args: unknown[]) =>
                wrap(
                  (obj as unknown as D1Database).withSession(
                    ...(args as [string?]),
                  ),
                );
            }
            if (prop === "prepare") {
              return (sql: string) => {
                const stmt = (obj as unknown as D1Database).prepare(sql);
                if (!armed || !sql.includes(matchSql)) return stmt;
                const wrapStmt = (
                  s: D1PreparedStatement,
                ): D1PreparedStatement =>
                  new Proxy(s, {
                    get(sObj, sProp) {
                      if (sProp === "bind") {
                        return (...params: unknown[]) =>
                          wrapStmt(sObj.bind(...params));
                      }
                      if (sProp === method) {
                        return async () => {
                          if (armed) {
                            armed = false;
                            entered.resolve();
                            await resume.promise;
                          }
                          return (
                            sObj[method] as () => Promise<unknown>
                          ).call(sObj);
                        };
                      }
                      const val = Reflect.get(sObj, sProp, sObj);
                      return typeof val === "function" ? val.bind(sObj) : val;
                    },
                  });
                return wrapStmt(stmt);
              };
            }
            const val = Reflect.get(obj, prop, obj);
            return typeof val === "function" ? val.bind(obj) : val;
          },
        });
      return { db: wrap(baseDb), entered: entered.promise, release: resume.resolve };
    };
    // A run that ends without pausing missed its SQL match. Fail then, because
    // nothing would ever settle the wait.
    const reachPause = (entered: Promise<void>, run: Promise<unknown>) =>
      Promise.race([
        entered,
        run.then(
          () => {
            throw new Error("pause_never_reached");
          },
          (cause: unknown) => {
            throw new Error("pause_never_reached", { cause });
          },
        ),
      ]);

    // 0. Legacy unversioned initial run enters uncertain / catalog_pending with revision 1
    assert.equal(await runCommunityJob(ports, jobs, sealed.jobId), "uncertain");
    assert.equal(providerPolls, 1);
    assert.equal(pending.length, 1);

    // 1. Interleaving A: duplicate paused after initial revision check and before owner lookup.
    // Winner polls once and schedules revision N+1; releasing the old wake must poll 0 times
    // and leave only the single successor wake [N+1].
    const wake1 = pending.shift()!;
    now = wake1.deliverAt;
    const ownerPause = interceptOnce(
      ports.db,
      "SELECT account_id FROM media_submissions",
      "first",
    );
    const delayedOwnerWake = runCommunityJob(
      { ...ports, db: ownerPause.db },
      jobs,
      wake1.jobId,
      wake1.revision,
    );
    await reachPause(ownerPause.entered, delayedOwnerWake);
    await runCommunityJob(ports, jobs, wake1.jobId, wake1.revision);
    const pollsAfterWinner1: number = providerPolls;
    assert.equal(pollsAfterWinner1, 2);
    assert.deepEqual(
      pending.map((w) => w.revision),
      [wake1.revision! + 1],
    );
    ownerPause.release();
    await delayedOwnerWake;
    assert.equal(
      providerPolls,
      pollsAfterWinner1,
      "delayed duplicate paused before owner lookup must not poll again",
    );
    assert.deepEqual(
      pending.map((w) => w.revision),
      [wake1.revision! + 1],
      "delayed duplicate paused before owner lookup must not enqueue another wake",
    );

    // 2. Interleaving B: duplicate paused right before leaseJob UPDATE ... RETURNING *.
    // Winner runs (via legacy unversioned entry on the resumed active phase) and bumps revision;
    // releasing the paused versioned wake must fail atomic lease revision fence with 0 polls / 0 wakes.
    const wake2 = pending.shift()!;
    now = wake2.deliverAt;
    const leasePause = interceptOnce(
      ports.db,
      "UPDATE publication_jobs SET lease_token=?",
      "first",
    );
    const delayedLeaseWake = runCommunityJob(
      { ...ports, db: leasePause.db },
      jobs,
      wake2.jobId,
      wake2.revision,
    );
    await reachPause(leasePause.entered, delayedLeaseWake);
    // Job is now resumed in catalog_reserve at wake2.revision; an unversioned wake steps it cleanly.
    await runCommunityJob(ports, jobs, wake2.jobId);
    const pollsAfterWinner2: number = providerPolls;
    assert.equal(pollsAfterWinner2, 3);
    assert.deepEqual(
      pending.map((w) => w.revision),
      [wake2.revision! + 1],
    );
    leasePause.release();
    await delayedLeaseWake;
    assert.equal(
      providerPolls,
      pollsAfterWinner2,
      "delayed duplicate paused before leaseJob must not steal later revision",
    );
    assert.deepEqual(
      pending.map((w) => w.revision),
      [wake2.revision! + 1],
    );

    // 3. Interleaving C: winner commits writtenRevision (R -> R+1) and pauses right before
    // successor scheduling; another wake already advances R+1 -> R+2. Releasing winner #1 must
    // neither touch due_at nor enqueue a stale successor wake.
    const wake3 = pending.shift()!;
    now = wake3.deliverAt;
    const schedulePause = interceptOnce(
      ports.db,
      "SELECT phase, error_code, revision, progress_json FROM publication_jobs WHERE job_id=? AND revision=?",
      "first",
    );
    const delayedScheduleWinner = runCommunityJob(
      { ...ports, db: schedulePause.db },
      jobs,
      wake3.jobId,
      wake3.revision,
    );
    await reachPause(schedulePause.entered, delayedScheduleWinner);
    assert.equal(providerPolls, 4);
    // Advance the job from R+1 -> R+2 while winner #1 is paused before scheduling R+1.
    now += 15_000;
    await runCommunityJob(ports, jobs, wake3.jobId, wake3.revision! + 1);
    assert.equal(providerPolls, 5);
    assert.deepEqual(
      pending.map((w) => w.revision),
      [wake3.revision! + 2],
    );
    schedulePause.release();
    await delayedScheduleWinner;
    assert.deepEqual(
      pending.map((w) => w.revision),
      [wake3.revision! + 2],
      "paused winner whose writtenRevision was already superseded must not schedule a duplicate wake",
    );

    // 4. Legacy unversioned entry on uncertain job still works end-to-end.
    pending.length = 0;
    now += 15_000;
    assert.equal(await runCommunityJob(ports, jobs, sealed.jobId), "uncertain");
    assert.equal(providerPolls, 6);
    assert.equal(pending.length, 1);

    // 5. Interleaving D: delayed duplicate delivery of an ALREADY-ACTIVE phase (pin_audio).
    // Advance catalog_reserve -> pin_audio first, then hold one duplicate wake right before
    // leaseJob while a second wake advances pin_audio -> pin_lyrics. Releasing the stale
    // pin_audio wake must fail leaseJob's atomic revision fence without executing pin_lyrics.
    const { intent } = await readCanonicalIntent(f.canonicalPorts, sealed.jobId);
    await f.canonicalPorts.authorizeRecognition(originalOperationId(reservationId(intent)), hashJson(intent));
    recognitionReady = true;
    readyJobId = sealed.jobId;
    const readyWake = pending.shift()!;
    now = readyWake.deliverAt;
    assert.equal(
      await runCommunityJob(ports, jobs, readyWake.jobId, readyWake.revision),
      "pin_audio",
    );
    assert.equal(pending.length, 1);
    const activeWake = pending.shift()!;
    assert.equal(activeWake.deliverAt, now);

    const activeLeasePause = interceptOnce(
      ports.db,
      "UPDATE publication_jobs SET lease_token=?",
      "first",
    );
    const delayedActiveWake = runCommunityJob(
      { ...ports, db: activeLeasePause.db },
      jobs,
      activeWake.jobId,
      activeWake.revision,
    );
    await reachPause(activeLeasePause.entered, delayedActiveWake);
    // Winner executes pin_audio -> pin_lyrics and schedules [activeWake.revision + 1].
    const winnerActivePhase = await runCommunityJob(
      ports,
      jobs,
      activeWake.jobId,
      activeWake.revision,
    );
    assert.equal(winnerActivePhase, "pin_lyrics");
    assert.deepEqual(
      pending.map((w) => w.revision),
      [activeWake.revision! + 1],
    );

    activeLeasePause.release();
    const delayedActivePhase = await delayedActiveWake;
    assert.equal(delayedActivePhase, "pin_lyrics");
    const rowAfterActiveRace = await f.community.db
      .prepare("SELECT phase, revision FROM publication_jobs WHERE job_id=?")
      .bind(sealed.jobId)
      .first<{ phase: string; revision: number }>();
    assert.equal(
      rowAfterActiveRace?.phase,
      "pin_lyrics",
      "delayed active-phase wake must not advance pin_lyrics",
    );
    assert.equal(
      rowAfterActiveRace?.revision,
      activeWake.revision! + 1,
      "delayed active-phase wake must not bump revision past pin_lyrics",
    );
    assert.deepEqual(
      pending.map((w) => w.revision),
      [activeWake.revision! + 1],
      "delayed active-phase wake must not enqueue any extra wake",
    );
  } finally {
    await f.dispose();
  }
});
