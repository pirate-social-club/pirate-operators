import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { sha256 } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { canonical, CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import { acceptedIntent, reservationId } from "../packages/recognition/intent.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { h } from "./fixtures/web2-directory.ts";
import { managedInflight } from "./fixtures/managed-inflight.ts";

// The Web2 song queue is shared recognition, separate from managed_admissions.
// Simulate host snapshots and the initial pre-dispatch refusal. The queue,
// authorization window intersection, gate and call journal are real.
import { sharedRecognitionRuntime, type RecognitionWake } from "../services/shared-recognition-runtime.ts";
import { ReservationStore } from "../packages/recognition/reservation-store.ts";
import type { CanonicalCommunity } from "../packages/recognition/canonical-community.ts";

test(
  "queued A recognition before dispatch must not prevent the first B song",
  { timeout: 12000 },
  async (t) => {
    const signer = privateKeyToAccount(generatePrivateKey());
    const credentials = {
      host: "identify-eu-west-1.acrcloud.com",
      accessKey: "offline",
      accessSecret: "offline",
    };
    const binding = {
      schema: "pirate.managed-recognition-binding/1" as const,
      namespace: h("2"),
      catalogOrigin: "https://api-v2.acrcloud.com",
      bucketId: "1",
      projectId: "offline",
      identifyHost: credentials.host,
      accessKeySha256: hashJson({ accessKey: credentials.accessKey }),
      associationEvidenceSha256: h("5"),
    };
    const base = {
      schema: "pirate.recognition-profile/1" as const,
      namespace: binding.namespace,
      origin: "https://managed.example",
      signer: signer.address.toLowerCase(),
      providerBindingSha256: hashJson(binding),
    };
    const profile = { ...base, sha256: hashJson(base) },
      journal = { epoch: h("6"), restoreAnchorSha256: h("7") },
      quotas = { service: 8, community: 8 };
    const { host, A, B, communityId, rotate, service } = await managedInflight(t, {
      signer: profile.signer,
      providerBindingSha256: profile.providerBindingSha256,
    });
    const { intent, config } = await host.read(host.context.jobId);
    assert.deepEqual(config.policies.recognition, profile);
    function song(reg: ManagedPublishingRegistration, tag: string) {
      const audio = new Uint8Array(417 * 600);
      for (let i = 0; i < 600; i++) audio.set([0xff, 0xfb, 0x90, 0, tag.charCodeAt(0)], i * 417);
      const ownerWindow = { validFrom: reg.grant.validFrom, expiresAt: reg.grant.expiresAt };
      const p = acceptedIntent({
        ...intent,
        profileSha256: profile.sha256,
        jobId: "publication:" + tag,
        submissionId: tag,
        inputHash: hashText(tag),
        postId: hashText("post:" + tag),
        audioSha256: sha256(audio),
        audioBytes: audio.length,
        audioObjectKey: "staging/" + tag,
        ownerAuthorizationSha256: hashJson({
          schema: "pirate.owner-publishing-authorization/2",
          communityId,
          ownerWallet: reg.grant.ownerWallet,
          policy: reg.grant.policy,
          ...ownerWindow,
        }),
        acceptedAt: Date.now(),
      });
      return { intent: p, ownerWindow, audio };
    }
    const old = song(A, "a");
    const snapshots = new Map([[old.intent.jobId, old]]);
    let active = A;
    const ports = {
      async currentConfiguration() {
        return config;
      },
      async read(job: string) {
        return snapshots.get(job)!;
      },
      async audio(p: typeof intent) {
        return snapshots.get(p.jobId)!.audio;
      },
      async authorize(p: typeof intent) {
        if (active === A) throw new CommunityError("owner_budget_window_not_current", 409);
        return snapshots.get(p.jobId)!.ownerWindow;
      },
    } as unknown as CanonicalCommunity;
    async function queueFixture() {
      const db = openSqliteD1(":memory:"),
        DB = db as unknown as D1Database;
      t.after(() => db.close());
      await db.exec(await readFile(new URL("../packages/recognition/schema.sql", import.meta.url), "utf8"));
      await db
        .prepare("INSERT INTO shared_recognition_installation VALUES(?,?,?,?)")
        .bind(profile.namespace, profile.sha256, journal.epoch, journal.restoreAnchorSha256)
        .run();
      const store = new ReservationStore(DB, profile.namespace),
        failures: string[] = [];
      let sends = 0;
      async function wake(p: typeof intent) {
        const runtime = sharedRecognitionRuntime({
          db: DB,
          profile,
          signer,
          binding,
          credentials,
          catalogToken: "explicit-fixture-token",
          journal,
          quotas,
          communities: new Map([[communityId, ports]]),
          grants: new Map([[communityId, active.grant]]),
          queue: { async send() {} },
          diagnostics(event) {
            failures.push(event.code);
          },
          providerTransport: {
            async request() {
              sends++;
              return Response.json({ status: { code: 1001 } });
            },
          },
          async withdrawal() {
            throw Error("unused");
          },
          async cancellation() {
            throw Error("unused");
          },
        });
        const result: string[] = [];
        await runtime.queue({
          messages: [
            {
              body: { kind: "reservation", reservationId: reservationId(p) },
              ack() {
                result.push("ack");
              },
              retry() {
                result.push("retry");
              },
            } as unknown as Message<RecognitionWake>,
          ],
        });
        return result;
      }
      return { db, store, wake, failures, sends: () => sends };
    }
    const main = await queueFixture(),
      prior = await main.store.accept(old.intent);
    assert.deepEqual(await main.wake(old.intent), ["retry"]);
    assert.deepEqual(main.failures, ["owner_budget_window_not_current"]);
    assert.equal(await main.store.call(prior.reservation_id), null);
    // A received result is different from a provably unsent one.
    const received = await queueFixture(),
      accepted = await received.store.accept(old.intent);
    const call = await received.store.begin(old.intent, quotas);
    await received.store.dispatch(
      accepted.reservation_id,
      call.operation_id,
      call.request_sha256,
      Date.now(),
    );
    const body = canonical({ status: { code: 1001 } });
    await received.store.received(accepted.reservation_id, call.operation_id, {
      status: 200,
      contentType: "application/json",
      requestId: null,
      body,
      bodySha256: hashText(body),
    });
    // A lost provider reply is never proof of absence. Exercise the stored
    // unknown state and the race between a stale wake and dispatch.
    const abandoned = await queueFixture();
    const unavailable = await queueFixture();
    const contested = await queueFixture();
    const unknown = await queueFixture();
    const racing = await queueFixture();
    const released = await queueFixture();
    // Changed: a song now takes the gate only as it sends. These rows are as
    // version 977a988d leaves them: begun, not sent, and already at the gate.
    const atGate = (q: typeof main) => q.db
      .prepare("UPDATE shared_recognition_original_gate SET reservation_id=? WHERE namespace=?")
      .bind(prior.reservation_id, profile.namespace)
      .run();
    const begin = async (q: typeof main) => {
      await q.store.accept(old.intent);
      const started = await q.store.begin(old.intent, quotas);
      await atGate(q);
      return started;
    };
    await atGate(main);
    /** A was sent exactly this often, and nothing of it is or becomes public. */
    const priorSent = async (q: typeof main, times: 0 | 1) => {
      const row = await q.store.snapshot(prior.reservation_id, communityId);
      assert.equal((await q.store.call(prior.reservation_id)) === null ? 0 : 1, times);
      assert.equal(row?.state, times === 0 ? "queued" : "identification_unknown");
      assert.deepEqual([row?.posting_json, row?.publication_json, row?.recording_id], [null, null, null]);
    };
    const dispatch = async (q: typeof main, op: typeof call) =>
      q.store.dispatch(prior.reservation_id, op.operation_id, op.request_sha256, Date.now());
    const stale = await begin(abandoned);
    await begin(unavailable);
    const rival = await begin(contested);
    const sentOnce = await begin(unknown);
    await dispatch(unknown, sentOnce);
    await assert.rejects(dispatch(unknown, sentOnce), /recognition_original_journal_changed/);
    await priorSent(unknown, 1);
    const contender = await begin(racing);
    const undone = await begin(released);
    await dispatch(released, undone);
    await released.store.release(prior.reservation_id, undone.operation_id);
    await atGate(released);
    const charges = async (q: typeof main) =>
      (await q.db.prepare("SELECT * FROM shared_recognition_quota_charges ORDER BY scope").all()).results;
    const originalCharges = await charges(main);
    assert.equal(originalCharges.length, 2);
    await rotate();
    active = await service.forCommunity(communityId, "effect");
    assert.deepEqual(active, B);
    assert.deepEqual(await received.wake(old.intent), ["ack"]);
    assert.equal(received.sends(), 0);
    assert.equal(
      (await received.store.snapshot(accepted.reservation_id, communityId))?.state,
      "enrollment_pending",
    );
    const fresh = song(B, "b");
    snapshots.set(fresh.intent.jobId, fresh);
    const control = await queueFixture();
    await control.store.accept(fresh.intent);
    assert.deepEqual(await control.wake(fresh.intent), ["ack"]);
    assert.equal(control.sends(), 1);
    assert.equal(
      (await control.store.snapshot(reservationId(fresh.intent), communityId))?.state,
      "enrollment_pending",
    );
    await unknown.store.accept(fresh.intent);
    await unknown.wake(old.intent);
    assert.deepEqual(await unknown.wake(fresh.intent), ["retry"]);
    assert.equal(unknown.failures.at(-1), "recognition_catalog_pending");
    assert.equal((await unknown.store.call(prior.reservation_id))?.state, "unknown");
    assert.equal(unknown.sends(), 0);

    const originalRead = ports.read;
    let reads = 0;
    const race = t.mock.method(ports, "read", async (job: string) => {
      if (++reads === 2) await dispatch(racing, contender);
      return originalRead.call(ports, job);
    });
    await racing.wake(old.intent);
    race.mock.restore();
    assert.equal((await racing.store.call(prior.reservation_id))?.state, "unknown");
    await racing.store.accept(fresh.intent);
    assert.deepEqual(await racing.wake(fresh.intent), ["retry"]);
    assert.equal(racing.sends(), 0);

    await main.store.accept(fresh.intent);
    assert.deepEqual(await main.wake(old.intent), ["retry"]);
    assert.equal(main.failures.at(-1), "owner_authorization_outside_window");
    assert.equal(main.sends(), 0);
    assert.deepEqual(await charges(main), originalCharges);
    assert.deepEqual(await main.wake(old.intent), ["retry"]);
    assert.deepEqual(await charges(main), originalCharges);
    const result = await main.wake(fresh.intent);
    const held = await main.db
      .prepare("SELECT reservation_id FROM shared_recognition_original_gate WHERE namespace=?")
      .bind(profile.namespace)
      .first("reservation_id");
    const evidence = {
      failures: main.failures,
      priorHoldsGate: held === prior.reservation_id,
      sends: main.sends(),
      priorCall: await main.store.call(prior.reservation_id),
      priorState: (await main.store.snapshot(prior.reservation_id, communityId))?.state,
      nextState: (await main.store.snapshot(reservationId(fresh.intent), communityId))?.state,
    };
    assert.deepEqual(result, ["ack"], JSON.stringify(evidence));
    assert.equal(evidence.nextState, "enrollment_pending");
    assert.equal(main.sends(), 1);
    assert.equal(evidence.priorState, "queued");
    assert.equal(evidence.priorCall, null);
    assert.equal(evidence.priorHoldsGate, false);
    assert.equal((await charges(main)).length, 4);

    assert.deepEqual(await released.wake(old.intent), ["retry"]);
    await released.store.accept(fresh.intent);
    assert.deepEqual(await released.wake(fresh.intent), ["ack"]);
    assert.equal(released.sends(), 1);
    // Changed: B has the gate, so a late send of A is refused as waiting. Before
    // B, it could send once: see the note beside the last check in the service.
    await assert.rejects(dispatch(released, undone), /recognition_catalog_pending/);
    assert.deepEqual(await released.wake(old.intent), ["retry"]);
    assert.equal(released.sends(), 1, "the one request was B's");
    await priorSent(released, 0);

    // The old wake may have exhausted retries before the new grant was loaded.
    // The first successor song must make progress without that wake.
    await abandoned.store.accept(fresh.intent);
    assert.deepEqual(await abandoned.wake(fresh.intent), ["ack"]);
    assert.equal(abandoned.sends(), 1);
    assert.equal((await charges(abandoned)).length, 4);
    // Changed: refused because B has the gate, no longer because A lost it.
    await assert.rejects(dispatch(abandoned, stale), /recognition_catalog_pending/);
    assert.equal(abandoned.sends(), 1, "the one request was B's");
    await priorSent(abandoned, 0);
    assert.equal(await abandoned.store.call(prior.reservation_id), null);

    const gate = (q: typeof main) => q.db
      .prepare("SELECT reservation_id FROM shared_recognition_original_gate WHERE namespace=?")
      .bind(profile.namespace)
      .first("reservation_id");
    await unavailable.store.accept(fresh.intent);
    snapshots.delete(old.intent.jobId);
    assert.deepEqual(await unavailable.wake(fresh.intent), ["retry"]);
    assert.equal(await gate(unavailable), prior.reservation_id);
    assert.equal(unavailable.sends(), 0);
    snapshots.set(old.intent.jobId, old);

    // A concurrent dispatch wins after the second job observes the queued row.
    await contested.store.accept(fresh.intent);
    const late = t.mock.method(ports, "read", async (job: string) => {
      if (job === old.intent.jobId) await dispatch(contested, rival);
      return originalRead.call(ports, job);
    });
    assert.deepEqual(await contested.wake(fresh.intent), ["retry"]);
    late.mock.restore();
    assert.equal(await gate(contested), prior.reservation_id);
    assert.equal((await contested.store.call(prior.reservation_id))?.state, "unknown");
    assert.equal(contested.sends(), 0);
  },
);
