// Integration proof for the operator diagnostic of a lost execution. The real
// job step and store run over the community database. Only the driver is
// simulated, because the test chooses how an execution is lost.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Effect } from "effect";
import { HttpRequestError, RpcRequestError } from "viem";
import { CommunityError } from "../packages/community/common.ts";
import {
  publicationStep,
  type OperationResult,
  type PublicationDriver,
  type Reconciliation,
} from "../packages/community/publication.ts";
import {
  resumeUncertainJob,
  type ExternalOperation,
  type PublicationStep,
} from "../packages/community/publication-store.ts";
import { communityRuntime } from "./community-runtime.ts";

/** Stands for anything private that an error can carry. */
const MARKER = "private-marker";
const PRIVATE_URL = `https://${MARKER}.example.invalid/rpc`;
const TIME = 1000;

async function runtime(t: TestContext) {
  const f = await communityRuntime();
  t.after(() => f.dispose());
  await f.db
    .prepare("INSERT INTO community_accounts VALUES('private-account','public-author',0)")
    .run();
  let jobs = 0;
  return {
    /** One sealed submission with its own job, waiting at this step. */
    async job(phase: PublicationStep) {
      const id = `job-${++jobs}`;
      await f.db.batch([
        f.db
          .prepare(
            `INSERT INTO media_submissions(submission_id,account_id,author_id,post_id,idempotency_key,request_hash,metadata_json,captured_wallet,creator_json,audio_sha256,audio_bytes,object_key,upload_state,created_at,sealed_at)
             VALUES(?,'private-account','public-author',?,?,'hash','{}','moss','{}','hash',1,?,'sealed',0,0)`,
          )
          .bind(`submission-${id}`, `post-${id}`, `once-${id}`, `object-${id}`),
        f.db
          .prepare(
            "INSERT INTO publication_jobs(job_id,submission_id,input_hash,authority_json,phase,attempts,due_at,created_at,updated_at) VALUES(?,?,'hash','{}',?,0,0,0,0)",
          )
          .bind(id, `submission-${id}`, phase),
      ]);
      return {
        step: (driver: PublicationDriver) =>
          Effect.runPromise(publicationStep(f.db, id, driver, { now: () => TIME })),
        resume: () => resumeUncertainJob(f.db, id, "private-account", TIME),
        async read() {
          const row = (await f.db
            .prepare("SELECT * FROM publication_jobs WHERE job_id=?")
            .bind(id)
            .first<{ phase: string; error_code: string | null; progress_json: string }>())!;
          const operations = (
            await f.db
              .prepare("SELECT * FROM external_operations WHERE job_id=?")
              .bind(id)
              .all<ExternalOperation & { error_code: string | null }>()
          ).results;
          return {
            ...row,
            progress: JSON.parse(row.progress_json) as Record<string, unknown>,
            operation: (step: PublicationStep) => operations.find((o) => o.step === step)!,
            stored: JSON.stringify([row, operations]),
          };
        },
      };
    },
  };
}

const confirmed = (operation: ExternalOperation): OperationResult => ({
  kind: "confirmed",
  providerId: operation.operation_id,
  value: { ok: true },
});
function driver(
  ports: Pick<PublicationDriver, "execute"> & Partial<PublicationDriver>,
): PublicationDriver {
  return {
    request: async (job, step) => ({ input: job.input_hash, step }),
    prepare: async (operation) => ({
      replay: { kind: "provider_idempotency", provider: "simulated/1", key: operation.operation_id },
      payload: { ok: true },
    }),
    reconcile: async () => ({ kind: "unknown" }),
    validate: async () => {},
    ...ports,
  };
}

test("a lost execution keeps its public state and records one fixed cause without private data", async (t) => {
  const f = await runtime(t);
  const rpc = { body: { method: MARKER }, url: PRIVATE_URL };
  for (const [label, thrown, expected] of [
    ["sent or attempted, not visible", new CommunityError("publication_pending", 503), "publication_pending"],
    ["another publisher transaction", new CommunityError("publication_nonce_conflict", 409), "publication_nonce_conflict"],
    ["a code shared with reconciliation", new CommunityError("publication_reverted", 409), "publication_reverted"],
    ["managed service", new CommunityError("managed_service_unavailable", 503), "managed_service_unavailable"],
    ["a listed code with details", new CommunityError("publication_window_expired", 409, { note: MARKER }), "publication_window_expired"],
    ["request deadline", new DOMException(MARKER, "TimeoutError"), "execute_timeout"],
    ["node not reached", new HttpRequestError({ ...rpc, details: MARKER }), "execute_http_error"],
    ["node answered with an error", new RpcRequestError({ ...rpc, error: { code: -32000, message: MARKER } }), "execute_rpc_error"],
    ["a code that only a remote service names", new CommunityError("private_marker_code", 503), "execute_error"],
    ["a listed code on an ordinary error", Object.assign(new Error(MARKER), { code: "publication_pending" }), "execute_error"],
    ["a raw message", new Error(`${PRIVATE_URL} ${MARKER}`), "execute_error"],
    ["a thrown string", MARKER, "execute_error"],
    ["nothing", undefined, "execute_error"],
  ] as [string, unknown, string][]) {
    const job = await f.job("publication");
    let prepared: string | null = null;
    const phase = await job.step(
      driver({
        async execute(operation) {
          prepared = operation.prepared_json;
          throw thrown;
        },
      }),
    );
    const saved = await job.read();
    assert.deepEqual([phase, saved.phase, saved.error_code], ["uncertain", "uncertain", "external_result_uncertain"], label);
    assert.deepEqual(saved.progress, { resumePhase: "publication", executeErrorCode: expected }, label);
    const operation = saved.operation("publication");
    assert.deepEqual(
      [operation.status, operation.error_code, operation.result_json, operation.provider_id],
      ["uncertain", "external_result_uncertain", null, null],
      label,
    );
    assert(prepared !== null);
    assert.equal(operation.prepared_json, prepared, label);
    assert.doesNotMatch(saved.stored, /private-marker|private_marker_code/, label);
  }
});

test("the first cause survives reconciliation, changes only with another permitted send and ends with the result", async (t) => {
  const job = await (await runtime(t)).job("publication");
  let executions = 0;
  let failure = "publication_pending";
  let reconcile = async (_: ExternalOperation): Promise<Reconciliation> => ({ kind: "unknown" });
  const lost = driver({
    async execute() {
      executions++;
      throw new CommunityError(failure, 503);
    },
    reconcile: (operation) => reconcile(operation),
  });
  assert.equal(await job.step(lost), "uncertain");
  const original = (await job.read()).operation("publication").prepared_json;

  const again = async (expected: Record<string, unknown>, sends: number) => {
    await job.resume();
    assert.equal(await job.step(lost), "uncertain");
    const saved = await job.read();
    assert.equal(saved.error_code, "external_result_uncertain");
    assert.deepEqual(saved.progress, { resumePhase: "publication", ...expected });
    assert.equal(executions, sends);
    assert.equal(saved.operation("publication").prepared_json, original);
  };
  await again({ executeErrorCode: "publication_pending" }, 1);
  reconcile = async () => {
    throw new DOMException(MARKER, "TimeoutError");
  };
  await again({ executeErrorCode: "publication_pending", reconcileErrorCode: "reconcile_timeout" }, 1);
  // Only a proof of absence permits the second send, exactly as before.
  failure = "publication_window_expired";
  reconcile = async () => ({ kind: "absent", proof: "simulated" });
  await again({ executeErrorCode: "publication_window_expired" }, 2);

  reconcile = async (operation) => confirmed(operation);
  await job.resume();
  assert.equal(await job.step(lost), "published");
  assert.deepEqual((await job.read()).progress, { publication: { ok: true } });
  assert.equal(executions, 2);
});

test("a proved absence replays the same prepared operation and clears the execute diagnostic on confirmation", async (t) => {
  const job = await (await runtime(t)).job("publication");
  const attempts: unknown[] = [];
  const replay = driver({
    async execute(operation, leased) {
      attempts.push({
        id: operation.operation_id,
        hash: operation.request_hash,
        request: operation.request_json,
        prepared: operation.prepared_json,
        code: JSON.parse(leased!.progress_json).executeErrorCode,
      });
      if (attempts.length === 1) throw new CommunityError("publication_pending", 503);
      return confirmed(operation);
    },
    reconcile: async () => ({ kind: "absent", proof: "simulated" }),
  });
  assert.equal(await job.step(replay), "uncertain");
  const parked = await job.read();
  const saved = parked.operation("publication");
  assert.equal(parked.progress.executeErrorCode, "publication_pending");
  const identity = {
    id: saved.operation_id, hash: saved.request_hash,
    request: saved.request_json, prepared: saved.prepared_json,
  };
  await job.resume();
  assert.equal(await job.step(replay), "published");
  assert.deepEqual(attempts, [
    { ...identity, code: undefined },
    { ...identity, code: "publication_pending" },
  ]);
  assert.deepEqual((await job.read()).progress, { publication: { ok: true } });
});

test("a definite refusal found later replaces the lost cause", async (t) => {
  const job = await (await runtime(t)).job("pin_manifest");
  const refused = driver({
    async execute() {
      throw new CommunityError("managed_service_unavailable", 503);
    },
    reconcile: async (operation) => ({
      kind: "held",
      providerId: operation.operation_id,
      code: "funding_cap_exhausted",
      value: {},
    }),
  });
  assert.equal(await job.step(refused), "uncertain");
  assert.equal((await job.read()).progress.executeErrorCode, "managed_service_unavailable");
  await job.resume();
  assert.equal(await job.step(refused), "held");
  const saved = await job.read();
  assert.equal(saved.error_code, "funding_cap_exhausted");
  assert.deepEqual(saved.progress, { resumePhase: "pin_manifest" });
});

test("a lost companion is not reported as the cause of the step that holds the job", async (t) => {
  const job = await (await runtime(t)).job("pin_audio");
  const phase = await job.step(
    driver({
      companions: (step) => (step === "pin_audio" ? ["pin_lyrics"] : []),
      async execute(operation) {
        if (operation.step === "pin_lyrics") throw new CommunityError("managed_service_unavailable", 503);
        return confirmed(operation);
      },
    }),
  );
  assert.equal(phase, "pin_lyrics");
  const saved = await job.read();
  assert.deepEqual(saved.progress, { pin_audio: { ok: true } });
  assert.equal(saved.error_code, null);
  assert.equal(saved.operation("pin_lyrics").status, "uncertain");
});
