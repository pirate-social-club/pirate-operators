import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Effect } from "effect";
import type { Hex } from "viem";
import { communityRuntime } from "./community-runtime.ts";
import { CommunityError, hashText } from "../packages/community/common.ts";
import { catalogPhaseTransitionStatements } from "../packages/community/catalog-phase-transition.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import {
  publicationStep,
  type PublicationDriver,
} from "../packages/community/publication.ts";
import { leaseJob, loadJob } from "../packages/community/publication-store.ts";
import { communityReleaseApi } from "../services/community-release-api.ts";

const ORIGIN = "https://community.test";
const COMMUNITY_ID: Hex = hashText("community-truthful-wait-1");
const INPUT_HASH = "hash";

async function publicationWaitFixture() {
  const f = await communityRuntime();
  await f.db.batch(
    catalogPhaseTransitionStatements(
      f.db,
      await readFile("packages/community/catalog-phase-rebuild.sql", "utf8"),
    ),
  );
  const obligationSql = await readFile(
    "packages/community/catalog-obligation.sql",
    "utf8",
  );
  await f.db.batch(
    obligationSql
      .split(/;\s*(?=\n|$)/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => f.db.prepare(s)),
  );

  const sessionCookie = hashText("owner-session-seed").slice(2);
  const sessionHash = hashText(sessionCookie);
  const csrfValue = hashText("owner-csrf-seed").slice(2);
  const expiresAt = Date.now() + 3_600_000;
  const metadataJson = JSON.stringify({
    acceptedPolicy: CATALOG_OWNER_POLICY_VERSION,
  });
  const authorityJson = JSON.stringify({
    policy: {
      version: CATALOG_OWNER_POLICY_VERSION,
      sha256: CATALOG_OWNER_POLICY_HASH,
    },
  });
  const intentJson = JSON.stringify({ inputHash: INPUT_HASH });

  await f.db.batch([
    f.db.prepare(
      "INSERT INTO community_accounts(account_id,author_id,created_at) VALUES('private-account','public-author',0)",
    ),
    f.db.prepare(
      "INSERT INTO credential_bindings(binding_id,account_id,namespace,network,subject,created_at) VALUES('binding-1','private-account','moss',6343,'0x0000000000000000000000000000000000000001',0)",
    ),
    f.db
      .prepare(
        "INSERT INTO community_sessions(session_hash,community_id,community_origin,account_id,binding_id,csrf_token,expires_at) VALUES(?,?,?,?,?,?,?)",
      )
      .bind(
        sessionHash,
        COMMUNITY_ID,
        ORIGIN,
        "private-account",
        "binding-1",
        csrfValue,
        expiresAt,
      ),
    f.db
      .prepare(`INSERT INTO media_submissions(submission_id,account_id,author_id,post_id,idempotency_key,request_hash,metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,object_key,upload_state,created_at,sealed_at)
      VALUES('submission','private-account','public-author','post','once','hash',?,'moss','{}','hash',1,'object','sealed',0,0)`)
      .bind(metadataJson),
    f.db
      .prepare(
        "INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,due_at,created_at,updated_at) VALUES('job','submission',?,?,'publication',0,0,0)",
      )
      .bind(INPUT_HASH, authorityJson),
    f.db
      .prepare(
        "INSERT INTO publication_catalog_obligations(job_id,intent_json,intent_sha256,reservation_id,state) VALUES('job',?,'intent-sha','res-1','pending')",
      )
      .bind(intentJson),
  ]);

  async function ownerGetJobView(detailed = false) {
    const response = await communityReleaseApi(
      new Request(`${ORIGIN}/api/jobs/job`, {
        method: "GET",
        headers: {
          cookie: `__Host-community_session=${sessionCookie}`,
          ...(detailed ? { "x-pirate-posting-steps": "1" } : {}),
        },
      }),
      {
        DB: f.db,
        MEDIA: f.media,
        JOBS: { send: async () => {} },
      },
      { communityId: COMMUNITY_ID, origin: ORIGIN },
      async () => {
        throw new Error("unexpected_ready_call");
      },
      (body, status = 200) => Response.json(body, { status }),
    );
    assert.ok(response, "communityReleaseApi must handle GET /api/jobs/job");
    assert.equal(response.status, 200);
    return (await response.json()) as {
      phase: string;
      errorCode: string | null;
      catalog?: { state: string; stage: string };
      progress?: { completed: number; total: number };
      steps?: { key: string; state: string; startedAt: number | null }[];
      resumable: boolean;
    };
  }

  async function readJobErrorCode() {
    const row = await f.db
      .prepare("SELECT error_code FROM publication_jobs WHERE job_id='job'")
      .first<{ error_code: string | null }>();
    assert.ok(row, "expected publication_jobs row");
    return row.error_code;
  }

  return { ...f, ownerGetJobView, readJobErrorCode };
}

test("driver.prepare publication_fee_exceeds_cap surfaces truthful errorCode via real owner GET /api/jobs/:id without parking, then auto-publishes through catalog_confirm and clears on lower fee", async () => {
  const f = await publicationWaitFixture();
  try {
    let time = 10_000;
    let highFee = true;
    let executeCalls = 0;
    let errorCodeAtPrepared: string | null | undefined;
    const driver: PublicationDriver = {
      async request(job, step) {
        return { input: job.input_hash, step };
      },
      async prepare(op) {
        if (op.step === "publication" && highFee) {
          throw new CommunityError("publication_fee_exceeds_cap", 409);
        }
        return {
          replay: {
            kind: "provider_idempotency",
            provider: "simulated-ledger/1",
            key: op.operation_id,
          },
          payload: { signedBytes: `signed-${op.operation_id}` },
        };
      },
      async execute(op) {
        executeCalls += 1;
        if (op.step === "catalog_confirm") {
          await f.db
            .prepare(
              "UPDATE publication_catalog_obligations SET state='complete', promotion_receipt_json='{}' WHERE job_id='job'",
            )
            .run();
        }
        return { kind: "confirmed", providerId: `ok-${op.step}`, value: { ok: true } };
      },
      async reconcile() {
        return { kind: "unknown" };
      },
      async validate() {},
    };

    // Baseline before any fee failure: pending catalog obligation synthesizes catalog_pending.
    const beforeView = await f.ownerGetJobView();
    assert.equal(beforeView.phase, "publication");
    assert.equal(beforeView.errorCode, "catalog_pending");
    assert.equal(beforeView.catalog?.state, "pending");
    assert.deepEqual(beforeView.progress, { completed: 4, total: 6 });

    // Attempt 1 under high fee: rethrows exact CommunityError, records error_code without parking.
    await assert.rejects(
      Effect.runPromise(
        publicationStep(f.db, "job", driver, { now: () => time }),
      ),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.status === 409 &&
        err.code === "publication_fee_exceeds_cap",
    );

    const afterHighFee = await loadJob(f.db, "job");
    const opAfterHighFee = await f.db
      .prepare(
        "SELECT status FROM external_operations WHERE job_id='job' AND step='publication'",
      )
      .first<{ status: string }>();
    assert.equal(afterHighFee.phase, "publication");
    assert.equal(await f.readJobErrorCode(), "publication_fee_exceeds_cap");
    assert.equal(afterHighFee.revision, 0);
    assert.ok(afterHighFee.lease_token && afterHighFee.lease_until > time);
    assert.equal(opAfterHighFee?.status, "planned");
    assert.equal(executeCalls, 0);

    // Real owner GET /api/jobs/job returns truthful errorCode even with catalog obligation pending.
    const highFeeView = await f.ownerGetJobView();
    assert.equal(highFeeView.phase, "publication");
    assert.equal(highFeeView.errorCode, "publication_fee_exceeds_cap");
    assert.equal(highFeeView.catalog?.state, "pending");
    assert.equal(highFeeView.resumable, false);
    const detailed = await f.ownerGetJobView(true);
    assert.equal(detailed.progress, undefined);
    assert.deepEqual(detailed.steps?.at(-1), { key: "publishing", state: "waiting", startedAt: null });

    // Once lease expires and fee drops below cap (no manual resume), leaseJob atomically clears error_code and advances publication -> catalog_confirm -> published.
    time = afterHighFee.lease_until + 1;
    highFee = false;
    const afterPubPhase = await Effect.runPromise(
      publicationStep(
        f.db,
        "job",
        driver,
        { now: () => time },
        {
          async boundary(event) {
            if (event === "prepared") {
              errorCodeAtPrepared = await f.readJobErrorCode();
            }
          },
        },
      ),
    );
    assert.equal(afterPubPhase, "catalog_confirm");
    assert.equal(errorCodeAtPrepared, null);

    time += 100;
    const finalPhase = await Effect.runPromise(
      publicationStep(f.db, "job", driver, { now: () => time }),
    );
    assert.equal(finalPhase, "published");
    const publishedView = await f.ownerGetJobView();
    assert.equal(publishedView.phase, "published");
    assert.equal(publishedView.errorCode, null);
    assert.deepEqual(publishedView.progress, { completed: 6, total: 6 });
    assert.equal(executeCalls, 2);
  } finally {
    await f.dispose();
  }
});

test("a job paused at an unconfirmed step keeps its progress, and a stopped job reports none", async () => {
  const f = await publicationWaitFixture();
  try {
    const driver: PublicationDriver = {
      async request(job, step) {
        return { input: job.input_hash, step };
      },
      async prepare(op) {
        return {
          replay: {
            kind: "provider_idempotency",
            provider: "simulated-ledger/1",
            key: op.operation_id,
          },
          payload: { signedBytes: `signed-${op.operation_id}` },
        };
      },
      async execute() {
        throw new Error("reply lost");
      },
      async reconcile() {
        return { kind: "unknown" };
      },
      async validate() {},
    };
    assert.equal(
      await Effect.runPromise(
        publicationStep(f.db, "job", driver, { now: () => 10_000 }),
      ),
      "uncertain",
    );
    const paused = await f.ownerGetJobView();
    assert.equal(paused.phase, "uncertain");
    assert.deepEqual(paused.progress, { completed: 4, total: 6 });

    await f.db
      .prepare("UPDATE publication_jobs SET phase='failed' WHERE job_id='job'")
      .run();
    assert.equal((await f.ownerGetJobView()).progress, undefined);
  } finally {
    await f.dispose();
  }
});

test("later lease with different failure clears prior publication_fee_exceeds_cap atomically (no stale diagnostic)", async () => {
  const f = await publicationWaitFixture();
  try {
    let time = 10_000;
    let attempt = 0;
    const driver: PublicationDriver = {
      async request(job, step) {
        return { input: job.input_hash, step };
      },
      async prepare() {
        attempt += 1;
        if (attempt === 1) {
          throw new CommunityError("publication_fee_exceeds_cap", 409);
        }
        throw new CommunityError("publication_authority_changed", 403);
      },
      async execute() {
        assert.fail("must not execute");
      },
      async reconcile() {
        return { kind: "unknown" };
      },
      async validate() {},
    };

    await assert.rejects(
      Effect.runPromise(
        publicationStep(f.db, "job", driver, { now: () => time }),
      ),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "publication_fee_exceeds_cap",
    );
    const first = await loadJob(f.db, "job");
    assert.equal((await f.ownerGetJobView()).errorCode, "publication_fee_exceeds_cap");

    // Next lease hits a different prepare error -> leaseJob already cleared prior fee code atomically.
    time = first.lease_until + 1;
    await assert.rejects(
      Effect.runPromise(
        publicationStep(f.db, "job", driver, { now: () => time }),
      ),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "publication_authority_changed",
    );
    assert.equal(await f.readJobErrorCode(), null);
    const afterOther = await f.ownerGetJobView();
    assert.equal(afterOther.errorCode, "catalog_pending");
  } finally {
    await f.dispose();
  }
});

test("expired lease cannot write publication_fee_exceeds_cap after lease_until passes", async () => {
  const f = await publicationWaitFixture();
  try {
    let time = 10_000;
    const driver: PublicationDriver = {
      async request(job, step) {
        return { input: job.input_hash, step };
      },
      async prepare(_op, job) {
        assert.ok(job, "expected leased job");
        time = job.lease_until + 5;
        throw new CommunityError("publication_fee_exceeds_cap", 409);
      },
      async execute() {
        assert.fail("must not execute");
      },
      async reconcile() {
        return { kind: "unknown" };
      },
      async validate() {},
    };

    await assert.rejects(
      Effect.runPromise(
        publicationStep(f.db, "job", driver, { now: () => time }),
      ),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "publication_fee_exceeds_cap",
    );
    assert.equal(await f.readJobErrorCode(), null);
  } finally {
    await f.dispose();
  }
});

test("taken-over lease cannot write publication_fee_exceeds_cap while another worker holds an active lease", async () => {
  const f = await publicationWaitFixture();
  try {
    const time = 10_000;
    const driver: PublicationDriver = {
      async request(job, step) {
        return { input: job.input_hash, step };
      },
      async prepare(_op, job) {
        assert.ok(job, "expected leased job");
        const taken = await leaseJob(f.db, "job", job.lease_until);
        assert.ok(taken && taken.lease_token && taken.lease_token !== job.lease_token);
        throw new CommunityError("publication_fee_exceeds_cap", 409);
      },
      async execute() {
        assert.fail("must not execute");
      },
      async reconcile() {
        return { kind: "unknown" };
      },
      async validate() {},
    };

    await assert.rejects(
      Effect.runPromise(
        publicationStep(f.db, "job", driver, { now: () => time }),
      ),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "publication_fee_exceeds_cap",
    );
    const row = await loadJob(f.db, "job");
    assert.equal(await f.readJobErrorCode(), null);
    assert.ok(row.lease_token && row.lease_until > time);
  } finally {
    await f.dispose();
  }
});

test("publication_publisher_balance_low reaches the owner job view, follows each retry and leaves unrelated codes alone", async () => {
  const f = await publicationWaitFixture();
  try {
    let time = 10_000;
    let refusal = "publication_publisher_balance_low";
    const driver: PublicationDriver = {
      async request(job, step) {
        return { input: job.input_hash, step };
      },
      async prepare() {
        throw new CommunityError(refusal, 409);
      },
      async execute() {
        assert.fail("must not execute");
      },
      async reconcile() {
        return { kind: "unknown" };
      },
      async validate() {},
    };
    const refuse = async (code: string) => {
      refusal = code;
      await assert.rejects(
        Effect.runPromise(
          publicationStep(f.db, "job", driver, { now: () => time }),
        ),
        (err: unknown) => err instanceof CommunityError && err.code === code,
      );
      const job = await loadJob(f.db, "job");
      assert.equal(job.phase, "publication");
      assert.equal(job.revision, 0);
      time = job.lease_until + 1;
    };

    await refuse("publication_publisher_balance_low");
    const view = await f.ownerGetJobView();
    assert.equal(view.phase, "publication");
    assert.equal(view.errorCode, "publication_publisher_balance_low");
    assert.equal(view.catalog?.state, "pending");
    assert.equal(view.resumable, false);

    // Each retry reports only its own reason, in either order.
    await refuse("publication_fee_exceeds_cap");
    assert.equal(await f.readJobErrorCode(), "publication_fee_exceeds_cap");
    await refuse("publication_publisher_balance_low");
    assert.equal(await f.readJobErrorCode(), "publication_publisher_balance_low");

    // A refusal that is not a wait is never stored, and the old wait is gone.
    await refuse("publication_operator_not_quiescent");
    assert.equal(await f.readJobErrorCode(), null);
    assert.equal((await f.ownerGetJobView()).errorCode, "catalog_pending");

    // Leasing clears only the two wait codes.
    await f.db
      .prepare(
        "UPDATE publication_jobs SET error_code='external_result_uncertain' WHERE job_id='job'",
      )
      .run();
    await refuse("publication_operator_not_quiescent");
    assert.equal(await f.readJobErrorCode(), "external_result_uncertain");
  } finally {
    await f.dispose();
  }
});

test("an expired or taken-over lease cannot write publication_publisher_balance_low", async () => {
  for (const takenOver of [false, true]) {
    const f = await publicationWaitFixture();
    try {
      let time = 10_000;
      const driver: PublicationDriver = {
        async request(job, step) {
          return { input: job.input_hash, step };
        },
        async prepare(_op, job) {
          assert.ok(job, "expected leased job");
          if (takenOver) {
            const taken = await leaseJob(f.db, "job", job.lease_until);
            assert.ok(taken?.lease_token && taken.lease_token !== job.lease_token);
          } else time = job.lease_until + 5;
          throw new CommunityError("publication_publisher_balance_low", 409);
        },
        async execute() {
          assert.fail("must not execute");
        },
        async reconcile() {
          return { kind: "unknown" };
        },
        async validate() {},
      };
      await assert.rejects(
        Effect.runPromise(
          publicationStep(f.db, "job", driver, { now: () => time }),
        ),
        (err: unknown) =>
          err instanceof CommunityError &&
          err.code === "publication_publisher_balance_low",
      );
      assert.equal(await f.readJobErrorCode(), null);
    } finally {
      await f.dispose();
    }
  }
});

test("replay after interrupted prepare clears prior publication_fee_exceeds_cap atomically on next lease acquisition", async () => {
  const f = await publicationWaitFixture();
  try {
    let time = 10_000;
    let executeSeenErrorCode: string | null | undefined;
    const driver: PublicationDriver = {
      async request(job, step) {
        return { input: job.input_hash, step };
      },
      async prepare(op) {
        return {
          replay: {
            kind: "provider_idempotency",
            provider: "simulated-ledger/1",
            key: op.operation_id,
          },
          payload: { signedBytes: `signed-${op.operation_id}` },
        };
      },
      async execute(op) {
        executeSeenErrorCode = await f.readJobErrorCode();
        if (op.step === "catalog_confirm") {
          await f.db
            .prepare(
              "UPDATE publication_catalog_obligations SET state='complete', promotion_receipt_json='{}' WHERE job_id='job'",
            )
            .run();
        }
        return { kind: "confirmed", providerId: `ok-${op.step}`, value: { ok: true } };
      },
      async reconcile() {
        return { kind: "unknown" };
      },
      async validate() {},
    };

    await assert.rejects(
      Effect.runPromise(
        publicationStep(
          f.db,
          "job",
          driver,
          { now: () => time },
          {
            async boundary(event) {
              if (event === "prepared") {
                throw new Error("simulated_crash_after_prepared");
              }
            },
          },
        ),
      ),
      /simulated_crash_after_prepared/,
    );
    const interrupted = await loadJob(f.db, "job");
    await f.db
      .prepare(
        "UPDATE publication_jobs SET error_code='publication_fee_exceeds_cap' WHERE job_id='job'",
      )
      .run();

    // Next lease replays directly from prepared (skipping driver.prepare) and atomically clears prior fee code.
    time = interrupted.lease_until + 1;
    const afterPubPhase = await Effect.runPromise(
      publicationStep(f.db, "job", driver, { now: () => time }),
    );
    assert.equal(afterPubPhase, "catalog_confirm");
    assert.equal(executeSeenErrorCode, null);
  } finally {
    await f.dispose();
  }
});
