import assert from "node:assert/strict";
import test from "node:test";
import { loadJob } from "../packages/community/publication-store.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { reservationFixture } from "./recognition-reservation-fixture.ts";
import { drive, submit } from "./recognition-reservation-helpers.ts";

// Failure cases: every recheck of one catalog step reading the Directory again,
// a reservation sent or a reply recorded on the proof the step opened with
// rather than a live one, a proof outliving its step, and a shared proof hiding a job, account or
// authorization that changed underneath it. Real login, upload, seal, queue,
// D1 and reservation service; ACRCloud, IPFS and the chain are simulated.

async function harness() {
  const f = await reservationFixture(),
    app = f.apps[0]!,
    catalog = app.f.ports.catalog!,
    current = catalog.currentConfiguration;
  let reads = 0,
    answer = (_read: number, config: CommunityConfig): CommunityConfig => config;
  // The community's own catalog step only; the service reads through its own ports.
  catalog.currentConfiguration = async () => answer(++reads, await current());
  const sent = () => f.requests.map((request) => new URL(request.url).pathname);
  return {
    f,
    app,
    catalog,
    answer(next: typeof answer) {
      answer = next;
    },
    /** One queue delivery: what it read, what it sent and where the job is now. */
    async deliver(jobId: string) {
      const before = sent().length;
      reads = 0;
      app.f.posts.mine();
      await app.deliver(jobId);
      return { reads, sent: sent().slice(before), phase: (await loadJob(app.f.community.db, jobId)).phase };
    },
    async settle() {
      await f.recoverShared();
      for (let n = 0; n < 8 && f.wakes.length; n++) await f.deliverShared();
    },
  };
}

test("a catalog step reads the Directory once, then before each request that can change the reservation and after each reply", { timeout: 180000 }, async (t) => {
  const h = await harness();
  t.after(h.f.dispose);
  const song = await submit(h.f);

  const reserved = await h.deliver(song.jobId);
  assert.deepEqual(reserved.sent, ["/v1/reservations"]);
  assert.equal(reserved.phase, "uncertain");
  assert.equal(reserved.reads, 3, "one for the step, one before the reservation is sent and one after its reply");

  const pending = await h.deliver(song.jobId);
  assert.deepEqual(pending.sent, ["/v1/reservations/status"]);
  assert.equal(pending.reads, 2, "a status request changes nothing, so only its reply needs another read");

  let confirm: Awaited<ReturnType<typeof h.deliver>> | undefined, ready: typeof confirm;
  for (let round = 0; round < 45; round++) {
    await h.settle();
    const before = (await loadJob(h.app.f.community.db, song.jobId)).phase,
      step = await h.deliver(song.jobId);
    if (step.phase === "pin_audio") ready = step;
    if (before === "catalog_confirm" && step.sent.includes("/v1/reservations/commit")) confirm = step;
    if (step.phase === "published") break;
  }
  assert.equal((await loadJob(h.app.f.community.db, song.jobId)).phase, "published");
  assert.deepEqual(ready?.sent, ["/v1/reservations/status"], "the answer just checked is not asked for again");
  assert.equal(ready?.reads, 2, "one for the step and one after the reply");
  assert.deepEqual(confirm?.sent, ["/v1/reservations/commit"], "nor is the commit just answered");
  assert.equal(confirm?.reads, 3, "one for the step, one before the commit and one after its reply");
  const { promotion_receipt_json: receipt } = (await h.app.f.community.db.prepare("SELECT promotion_receipt_json FROM publication_catalog_obligations WHERE job_id=?")
    .bind(song.jobId).first<{ promotion_receipt_json: string }>())!;
  assert.equal(JSON.parse(receipt).payload.purpose, "publication_promoted", "the reply to the commit itself is kept");
});

test("authority that changes after a step opens stops the reservation before it is sent", { timeout: 180000 }, async (t) => {
  const h = await harness();
  t.after(h.f.dispose);
  const song = await submit(h.f);
  h.answer((read, config) => read === 1 ? config : { ...config, publisherRevocations: [...config.publisherRevocations, config.publisher] } as CommunityConfig);
  const refused = await h.deliver(song.jobId);
  assert.deepEqual(refused.sent, [], "nothing reaches the reservation service");
  assert.equal(refused.phase, "uncertain");

  // The proof belonged to that step only; the next one reads live authority.
  h.answer((_read, config) => config);
  assert.equal((await drive(h.f, song.jobId)).phase, "published");
});

test("a Directory change while the service is answering refuses the answer before anything is recorded", { timeout: 180000 }, async (t) => {
  const h = await harness();
  t.after(h.f.dispose);
  const song = await submit(h.f), { db } = h.app.f.community;
  const rows = async (sql: string) => (await db.prepare(sql).bind(song.jobId).all()).results;
  const recorded = async () => ({
    obligation: await rows("SELECT state,promotion_receipt_json FROM publication_catalog_obligations WHERE job_id=?"),
    confirmed: await rows("SELECT step FROM external_operations WHERE job_id=? AND status='confirmed' ORDER BY step"),
    absences: await rows("SELECT r.operation_id FROM external_operation_reconciliations r JOIN external_operations e USING(operation_id) WHERE e.job_id=?"),
    broadcasts: h.app.f.posts.broadcasts(),
  });
  type Reply = { purpose?: string; state?: string };
  const status = "/v1/reservations/status";
  const moments = new Map<string, (path: string, reply: Reply) => boolean>([
    ["absent", (path, reply) => path === status && reply.purpose === "reservation_absent"],
    ["ready", (path, reply) => path === status && reply.state === "ready"],
    ["bound", (path) => path === "/v1/reservations/bind"],
    ["committed", (path) => path === "/v1/reservations/commit"],
    ["found committed", (path, reply) => path === status && reply.state === "committed"],
  ]);
  let changed = false, moment: string | undefined, before: unknown;
  h.answer((_read, config) => changed ? { ...config, publisherRevocations: [...config.publisherRevocations, config.publisher] } as CommunityConfig : config);
  const transport = h.catalog.transport!;
  h.catalog.transport = async (request) => {
    const path = new URL(request.url).pathname, response = await transport(request);
    if (moment || !response.ok) return response;
    const { receipt } = await response.clone().json() as { receipt: { payload: Reply } };
    moment = [...moments].find(([, is]) => is(path, receipt.payload))?.[0];
    if (moment) {
      moments.delete(moment);
      before = await recorded();
      changed = true;
    }
    return response;
  };

  // The first reservation never reaches the service, so it is first found absent.
  h.f.flags.loseReserveBeforeService = true;
  const refused: string[] = [];
  let phase = "";
  for (let round = 0; round < 60 && phase !== "published"; round++) {
    await h.settle();
    moment = undefined;
    phase = (await h.deliver(song.jobId)).phase;
    if (!moment) continue;
    assert.equal(phase, "uncertain", moment);
    assert.deepEqual(await recorded(), before, `${moment}: nothing is recorded or broadcast`);
    refused.push(moment);
    changed = false;
  }
  assert.deepEqual(refused, ["absent", "ready", "bound", "committed", "found committed"]);
  assert.equal(phase, "published", "every answer is accepted once authority is what it was");
  assert.equal(h.app.f.posts.broadcasts(), 1);
});

test("a step's shared proof never hides an account, authorization or sealed song that changes during it", { timeout: 180000 }, async (t) => {
  const h = await harness();
  t.after(h.f.dispose);
  const song = await submit(h.f), { currentAccount, ownerAuthorization, media } = h.catalog, transport = h.catalog.transport!;
  const changes = {
    account: () => { h.catalog.currentAccount = async () => { throw new Error("account_changed"); }; },
    authorization: () => { h.catalog.ownerAuthorization = async () => ({ ...(h.app.f.ownerAuthorization as object), signature: "0x00" }); },
    media: () => { h.catalog.media = { head: async () => null } as unknown as typeof media; },
  };
  await h.deliver(song.jobId);
  for (let n = 0; n < 6; n++) await h.settle();
  // Each change lands after the service answered "ready" and before that answer is accepted.
  for (const change of Object.values(changes)) {
    let replies = 0;
    h.catalog.transport = async (request) => {
      const response = await transport(request);
      assert.equal(response.status, 200);
      if (++replies === 1) change();
      return response;
    };
    const step = await h.deliver(song.jobId);
    assert.deepEqual(step.sent, ["/v1/reservations/status"]);
    assert.equal(step.phase, "uncertain", change.toString());
    Object.assign(h.catalog, { currentAccount, ownerAuthorization, media, transport });
  }
  assert.equal((await h.deliver(song.jobId)).phase, "pin_audio", "the same answer is accepted once nothing changes");
});
