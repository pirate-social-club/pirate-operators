import assert from "node:assert/strict";
import test from "node:test";
import { hashText } from "../packages/community/common.ts";
import { admissionId, getAdmission } from "../packages/moderation/admission-store.ts";
import { ownerBudgetKey, reserveOwnerBudget, settleOwnerBudget } from "../packages/release/owner-grant.ts";
import type { ManagedPublishingRegistration } from "../packages/release/managed-publishing-admission.ts";
import { managedInflight } from "./fixtures/managed-inflight.ts";

test(
  "in-flight A pin read and B-side replay settle only A after a lost add reply",
  { timeout: 12000 },
  async (t) => {
    const {
      host,
      A,
      B,
      first,
      second,
      db,
      service,
      communityId,
      rotate,
      worker,
      env,
      pin,
      entered,
      release,
      adds,
    } = await managedInflight(t);
    const sent = await pin(first, false);
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.equal(sent.body.result.state, "uncertain");
    assert.equal(adds(), 1);
    const rows = async () =>
      (await db.prepare("SELECT asset,period,status,actual FROM spending_reservations ORDER BY asset").all())
        .results;
    const period = ownerBudgetKey(A.grant, "songs").period;
    assert.deepEqual(
      await rows(),
      ["ipfs_add_attempts", "pin_adds", "pin_bytes", "songs"].map((asset) => ({
        asset,
        period,
        status: "reserved",
        actual: null,
      })),
    );
    const reading = pin(first, true);
    await Promise.race([entered.promise, reading.then((res) => assert.fail(JSON.stringify(res)))]);
    try {
      await rotate();
      const health = (r: ManagedPublishingRegistration) =>
        worker.fetch(
          new Request(second.origin + "/health", {
            headers: {
              "x-pirate-community": communityId,
              "x-pirate-owner-grant": r.grant.sha256,
            },
          }) as Parameters<typeof worker.fetch>[0],
          env(second),
        );
      assert.equal((await health(A)).status, 409);
      assert.equal((await health(B)).status, 200);
      assert.deepEqual(await service.forCommunity(communityId, "read", host.context.jobId), A);
      assert.deepEqual(await service.forCommunity(communityId, "effect", host.context.jobId), B);
    } finally {
      release.resolve();
    }
    for (const result of [await reading, await pin(second, true), await pin(second, false)]) {
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.operationId, sent.body.operationId);
      assert.equal(result.body.grantSha256, A.grant.sha256);
      assert.equal(result.body.result.state, "confirmed");
    }
    const denied = await pin(second, false, "lyrics");
    assert.equal(denied.status, 403, JSON.stringify(denied.body));
    assert.equal(denied.body.error, "owner_grant_outside_window");
    assert.equal(adds(), 1);
    assert.deepEqual(await rows(), [
      { asset: "ipfs_add_attempts", period, status: "settled", actual: "1" },
      { asset: "pin_adds", period, status: "settled", actual: "1" },
      { asset: "pin_bytes", period, status: "settled", actual: String((await host.audio()).length) },
      { asset: "songs", period, status: "reserved", actual: null },
    ]);
    assert.equal(
      await db
        .prepare(
          "SELECT COUNT(*) AS n FROM spending_budgets WHERE period=? AND (spent!='0' OR reserved!='0')",
        )
        .bind(ownerBudgetKey(B.grant, "songs").period)
        .first("n"),
      0,
    );
  },
);

test(
  "first status under B settles A and queued moderation cannot spend either window",
  { timeout: 12000 },
  async (t) => {
    const {
      host,
      A,
      B,
      first,
      second,
      DB,
      db,
      service,
      communityId,
      rotate,
      worker,
      env,
      pin,
      release,
      adds,
    } = await managedInflight(t);
    const sent = await pin(first, false);
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const song = host.context.jobId,
      other = "non-song";
    const operation = "recognition:offline";
    await reserveOwnerBudget(DB, A.grant, "recognition_requests", operation, hashText(other), "1");
    const admission = await worker.fetch(
      new Request(first.origin + "/v1/admissions", { method: "POST" }) as Parameters<typeof worker.fetch>[0],
      env(first),
    );
    assert.equal(admission.status, 403);
    assert.deepEqual(await admission.json(), { error: "fresh_catalog_release_path_required" });
    // No Web2 producer for these rows. Seed historical wakes only to exercise
    // the actual queue with and without an owner-song reservation.
    const jobs = [song, other];
    for (const job of jobs)
      await db
        .prepare(
          `INSERT INTO managed_admissions
    (admission_id,community_id,submission_id,job_id,request_hash,request_json,authority_json,budget_period,state,created_at,updated_at)
    VALUES(?,?,?,?,?,'{}','{}','offline','queued',?,?)`,
        )
        .bind(admissionId(communityId, job), communityId, job, job, hashText(job), Date.now(), Date.now())
        .run();
    await rotate();
    const selected = await service.forCommunity(communityId, "read", song);
    assert.deepEqual(selected, A);
    assert.deepEqual(await service.forCommunity(communityId, "read", other), B);
    assert.deepEqual(await service.forCommunity(communityId, "read"), B);
    const spending = async () =>
      (await db.prepare("SELECT * FROM spending_reservations ORDER BY rowid").all()).results;
    const before = await spending();
    const ack: string[] = [],
      retry: string[] = [];
    const batch = {
      messages: jobs.map((job) => ({
        body: { admissionId: admissionId(communityId, job) },
        ack() {
          ack.push(job);
        },
        retry() {
          retry.push(job);
        },
      })),
    };
    await worker.queue(batch as unknown as MessageBatch<{ admissionId: string }>, env(second));
    assert.deepEqual(ack, jobs);
    assert.deepEqual(retry, []);
    for (const job of jobs) {
      const row = await getAdmission(DB, admissionId(communityId, job));
      assert.equal(row.state, "held");
      assert.equal(row.error_code, "managed_pairing_changed");
    }
    assert.deepEqual(await spending(), before);
    assert.equal(await db.prepare("SELECT count(*) n FROM moderation_provider_calls").first("n"), 0);
    release.resolve();
    const confirmed = await pin(second, true);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal(confirmed.body.grantSha256, A.grant.sha256);
    assert.equal(confirmed.body.operationId, sent.body.operationId);
    assert.equal(confirmed.body.result.state, "confirmed");
    assert.equal(adds(), 1);
    // The pin endpoint does not settle song slots or standalone recognition.
    // Those require the retained original. Never infer it from today's grant.
    await assert.rejects(
      settleOwnerBudget(DB, B.grant, "recognition_requests", operation, "1"),
      /reservation_missing/,
    );
    for (let i = 0; i < 2; i++) {
      await settleOwnerBudget(DB, selected.grant, "songs", "owner-song:" + song, "1");
      await settleOwnerBudget(DB, A.grant, "recognition_requests", operation, "1");
    }
    assert.deepEqual(await service.forCommunity(communityId, "read", song), A);
    const counters = async (r: ManagedPublishingRegistration) =>
      (
        await db
          .prepare(
            "SELECT asset,reserved,spent FROM spending_budgets WHERE scope=? AND period=? ORDER BY asset",
          )
          .bind(ownerBudgetKey(r.grant, "songs").scope, ownerBudgetKey(r.grant, "songs").period)
          .all()
      ).results;
    const assets = ["pin_adds", "pin_bytes", "post_fee_wei", "recognition_requests", "songs"];
    assert.deepEqual(
      await counters(B),
      assets.map((asset) => ({ asset, reserved: "0", spent: "0" })),
    );
    const costs = ["1", String((await host.audio()).length), "0", "1", "1"];
    assert.deepEqual(
      await counters(A),
      assets.map((asset, i) => ({ asset, reserved: "0", spent: costs[i] })),
    );
  },
);
