import assert from "node:assert/strict";
import test from "node:test";
import { loadJob } from "../packages/community/publication-store.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { reservationFixture } from "./recognition-reservation-fixture.ts";
import { drive, submit } from "./recognition-reservation-helpers.ts";

// Failure cases: every recheck of one catalog step reading the Directory again,
// a reservation sent on the proof the step opened with rather than a live one,
// a proof outliving its step, and a shared proof hiding a job, account or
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

test("a catalog step reads the Directory once, and once more before each request that can change the reservation", { timeout: 180000 }, async (t) => {
  const h = await harness();
  t.after(h.f.dispose);
  const song = await submit(h.f);

  const reserved = await h.deliver(song.jobId);
  assert.deepEqual(reserved.sent, ["/v1/reservations"]);
  assert.equal(reserved.phase, "uncertain");
  assert.equal(reserved.reads, 2, "one for the step, one before the reservation is sent");

  const pending = await h.deliver(song.jobId);
  assert.deepEqual(pending.sent, ["/v1/reservations/status"]);
  assert.equal(pending.reads, 1, "a status request changes nothing and needs one read");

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
  assert.deepEqual(ready?.sent, ["/v1/reservations/status", "/v1/reservations/status"]);
  assert.equal(ready?.reads, 1, "accepting the ready reservation reuses its step's read");
  assert.deepEqual(confirm?.sent, ["/v1/reservations/commit", "/v1/reservations/status"]);
  assert.equal(confirm?.reads, 2, "confirming reads once for the step and once before the commit");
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
