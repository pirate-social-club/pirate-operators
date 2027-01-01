import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { canonical, hashJson } from "../packages/community/common.ts";
import { signCanonicalRequest, verifyCanonicalResponse } from "../packages/recognition/canonical-protocol.ts";
import { proofHeader, receiptHeader } from "../packages/recognition/collector-channel.ts";
import { originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { rows } from "./recognition-reservation-helpers.ts";
import { workerMailbox } from "./fixtures/recognition-mailbox-requests.ts";
import { song } from "./fixtures/recognition-songs.ts";

test("the first open, collection and answer honor independent Mailbox and Worker clocks", { timeout: 120_000 }, async t => {
  const f = await song(t, { named: true });
  const config = f.host.configuration;
  // Site time runs normally. Freeze only the two remote clocks, with a real
  // stored challenge and signature, so transport cannot hide even one ms.
  const clocks = (lead: number) => {
    const worker = Date.now();
    return { worker, mailbox: worker + lead };
  };
  let time = clocks(100);
  const box = await workerMailbox(t, f.service, f, 5_000, true, time);
  for (const lead of [100, 20, -100, 0, 1, 5_000, 5_001]) {
    if (lead !== 100) {
      time = clocks(lead);
      await box.reopen(undefined, time);
    }
    const wire = await signCanonicalRequest(f.inputs.signer, config, "read", { jobId: f.jobId },
      Math.floor(time.worker / 1000));
    const id = hashJson(wire), cancel = "/cancel/" + id;
    const meta = { "content-type": "application/json", "x-pirate-question-sha256": id };
    const headers: Record<string, string> = { ...meta, ...await box.proof("/open", undefined, meta) };
    assert.equal(JSON.parse(headers[proofHeader]!).expiresAt, time.mailbox + 10_000);
    if (lead === 20) {
      // Between issue and verification only the Mailbox advances. Keep the
      // original signed proof and its stored expiry across the clock step.
      time = { worker: time.worker, mailbox: time.worker + 200 };
      await box.reopen(undefined, time);
    }
    const open = () => box.raw("/open", headers, canonical(wire));
    const first = open();
    if (lead === 5_001) {
      assert.equal((await first).status, 403);
      assert.equal((await box.post(cancel)).status, 403);
      continue;
    }
    // At +5 s the waiting poll is already due on the Mailbox clock.
    // All other offsets must succeed on their first poll.
    const early = first.then(r => assert.fail("first /open returned " + r.status));
    const poll = () => Promise.race([early, box.post("/collect", undefined,
      lead === 5_000 ? {} : { prefer: "wait=5" })]);
    let result = await poll();
    for (let i = 0; lead === 5_000 && result.status === 204 && i < 5; i++)
      result = await poll();
    assert.equal(result.status, 200);
    const claim = await result.json() as { wire: typeof wire; generation: number; leaseUntil: number };
    assert.deepEqual(claim.wire, wire);
    assert.equal(claim.generation, 1);
    assert.equal(claim.leaseUntil, time.mailbox + 5_000);
    assert.equal(await box.answer(claim, await box.produce(claim)), 204);
    const answer = await first;
    assert.equal(answer.status, 200);
    const bytes = new Uint8Array(await answer.arrayBuffer());
    await verifyCanonicalResponse(JSON.parse(answer.headers.get(receiptHeader)!), wire, config, bytes);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)).intent, f.intent);
    t.diagnostic(JSON.stringify({ lead, open: answer.status, collect: result.status, leaseMs: claim.leaseUntil - time.mailbox }));
    assert.equal((await open()).status, 403);
    const proof = await box.proof(cancel);
    assert.equal((await box.raw(cancel, proof)).status, 204);
    assert.equal((await box.raw(cancel, proof)).status, 403);
    const wrong = box.site(f, 0, "site");
    assert.equal((await wrong.ask(wire)).status, 403);
    assert.equal((await wrong.cancel(wire)).status, 403);
  }

  // The Worker still sees a live proof. The issuing Mailbox has reached expiry.
  time = clocks(100);
  await box.reopen(undefined, time);
  const path = "/cancel/" + hashJson(f.intent), proof = await box.proof(path);
  await box.reopen(undefined, { worker: time.worker, mailbox: time.mailbox + 10_000 });
  assert.equal((await box.raw(path, proof)).status, 403);
  assert.equal(f.offline.mock.callCount(), 0);
});

test("an answer held at the Worker past its lease recovers with one reservation", { timeout: 60_000 }, async t => {
  const f = await song(t, { named: true });
  let holdUntil = 0, remaining = 0;
  const box = await workerMailbox(t, { ...f.service, async collectorConfiguration(id) {
    if (holdUntil) {
      remaining = holdUntil - Date.now();
      holdUntil = 0;
      await delay(Math.max(0, remaining) + 10);
    }
    return f.service.collectorConfiguration(id);
  } }, f, 2_000);
  const operationId = originalOperationId(reservationId(f.intent));
  const wire = await signCanonicalRequest(f.inputs.signer, f.host.configuration, "authorize",
    { source: f.intent, operationId });
  const first = box.ask(wire, 4_000);
  const claim = await box.collect();
  assert.deepEqual(claim.wire, wire);
  const reply = await box.produce(claim);
  const reservations = () => rows(f.host.community.db, "spending_reservations");
  const before = await reservations();
  assert.deepEqual(before.map(row => [row.reservation_id, row.status]), [[operationId, "reserved"]]);

  // Only the answer's configuration read is slow. The site has already acted.
  holdUntil = claim.leaseUntil;
  const late = await box.answer(claim, reply);
  const open = (await first).status;
  t.diagnostic(JSON.stringify({ remaining, late, open }));
  assert.ok(remaining > 0);
  assert.equal(late, 409);
  assert.equal(open, 504);

  const recovered = box.client.authorize(f.intent, operationId);
  const next = await box.collect();
  assert.notEqual(next.wire.payload.nonce, wire.payload.nonce);
  assert.deepEqual(next.wire.body, wire.body);
  assert.equal(await box.answer(next, await box.produce(next)), 204);
  assert.deepEqual(await recovered, { validFrom: f.host.grant.validFrom, expiresAt: f.host.grant.expiresAt });
  assert.deepEqual(await reservations(), before);
  assert.equal(f.offline.mock.callCount(), 0);
});
