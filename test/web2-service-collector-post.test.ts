import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { hashJson } from "../packages/community/common.ts";
import { originalOperationId, reservationId } from "../packages/recognition/intent.ts";
import { servicePost } from "./fixtures/web2-service-post.ts";

// A live child can keep returning the right digest after its service dies.
// Delay an actual claimed authorization until after that loss. A second,
// distinct authorization must also stay unanswered during the drain.
test("only the foreground holder can collect and finish the first song", { timeout: 180_000 }, async t => {
  const f = await servicePost(t);
  const { site, state, peer, mailbox } = f;
  await peer.refused();
  const owner = await f.acquire();
  await assert.rejects(owner.open(), { message: "approval_pending" });
  assert.equal(peer.starts, 0);
  assert.equal(mailbox.polls, 0);
  site.chain.releaseSafe();
  // Change one field per attempt. A later lease check or unrelated error
  // must never stand in for the refusal being exercised.
  async function refuse<K extends keyof typeof state>(key: K, value: typeof state[K],
    expected: { message: string; status?: number; name?: string }) {
    const previous = state[key];
    assert.notDeepEqual(value, previous);
    state[key] = value;
    try {
      await assert.rejects(owner.open(), expected, key);
      assert.equal(peer.starts, 0);
      assert.equal(mailbox.polls, 0);
    } finally { state[key] = previous; }
  }
  await refuse("held", true, { message: "transition_held" });
  await refuse("retired", false, { message: "prior_writer_active" });
  await refuse("storage", false, { message: "storage_unavailable" });
  await refuse("gate", false, { message: "gate_closed" });
  await refuse("bootId", "d".repeat(64), { message: "boot_changed" });
  await refuse("generation", 2, { message: "generation_changed" });
  await refuse("instance", "f".repeat(64), { message: "web2_collector_receipt_mismatch", status: 409 });
  assert.deepEqual(await peer.observe(), JSON.parse(state.expectedLoaded));
  await refuse("expectedLoaded", JSON.stringify({ bootId: state.bootId, digest: "0".repeat(64) }),
    { message: "collector_snapshot_unavailable" });
  assert.deepEqual(await peer.observe(), JSON.parse(state.expectedLoaded));
  await refuse("applied", "", { name: "SyntaxError", message: "Unexpected end of JSON input" });
  await refuse("applied", state.applied + " ", { message: "web2_collector_receipt_mismatch", status: 409 });
  await refuse("practice", state.practice + " ", { message: "web2_collector_receipt_mismatch", status: 409 });
  await refuse("admission", f.expired, { message: "web2_host_admission_expired" });
  await refuse("admission", f.next, { message: "admission_generation_changed" });
  await refuse("slot", f.original, { message: "collector_installation_changed", status: 403 });
  const first = await owner.open();
  await first.poll;
  assert.equal(peer.admissions, 1);
  await peer.refused();
  await assert.rejects(first.replay(), { message: "decision already consumed" });
  assert.equal(peer.admissions, 1);

  const posting = site.publish(await site.login());
  const claim = await Promise.race([mailbox.held.promise, posting.then(() => assert.fail("authorization skipped"))]);
  const operation = originalOperationId(reservationId(claim.source));
  assert.equal(claim.operationId, operation);
  const fresh = hashJson({ operation, purpose: "after-loss" });
  const rows = async () => (await site.application.db.prepare(
    "SELECT reservation_id,status,actual FROM spending_reservations WHERE reservation_id IN (?,?) ORDER BY reservation_id"
  ).bind(operation, fresh).all()).results;
  const audio = mailbox.audio;
  try {
    await first.lose();
    await assert.rejects(owner.open(), (error: unknown) => error === owner.lost.reason);
    await peer.observe();
    await peer.refused();
    assert.equal((await site.application.fetch("/api/feed")).status, 200);
    assert.equal((await mailbox.ask(claim.source, fresh)).status, 504);
    assert.deepEqual(await rows(), []);
    const replacement = await f.acquire();
    const opening = replacement.open();
    // Wait for the old run to exit and for the peer to read past start
    // on the new wire. The held sender must still own the old job.
    await Promise.race([
      Promise.all([first.runEnded, peer.waiting]).then(() => turn()),
      first.drained.then(() => assert.fail("drained with sender held")),
      opening.then(() => assert.fail("opened with sender held")),
    ]);
    assert.deepEqual(peer.events, ["admit", "waiting"]);
    assert.deepEqual([peer.starts, peer.attempts, peer.admissions], [1, 1, 1]);
    assert.equal(mailbox.audio, audio);
    mailbox.release.resolve();
    await first.drained;
    assert.deepEqual(peer.events.slice(0, 4), ["admit", "waiting", "send-exit", "drain"]);
    assert.deepEqual(await rows(), []);
    assert.equal(mailbox.audio, audio);
    const second = await opening;
    await second.poll;
    assert.equal(peer.admissions, 2);
    assert.deepEqual([peer.starts, peer.attempts], [2, 2]);
    assert.deepEqual(peer.events, ["admit", "waiting", "send-exit", "drain", "admit"]);
    const song = await posting;
    assert.equal(song.job.phase, "published");
    await site.assertPublicSong(song);
    const snapshot = await site.recognitionSnapshot(song.jobId);
    assert.equal(snapshot.originalCall.operation_id, operation);
    assert.equal(snapshot.originalCall.state, "received");
    assert.deepEqual(await rows(), [{ reservation_id: operation, status: "settled", actual: "1" }]);
    assert.deepEqual(mailbox.generations.slice(0, 2), [1, 2]);
    assert.ok(mailbox.answers > 0 && mailbox.audio > audio);
    assert.equal(site.effects.broadcasts, 1);
    assert.equal(site.effects.catalogUploads, 1);
    assert.equal(mailbox.direct, 0);
    await second.stop();
    assert.deepEqual(peer.events, ["admit", "waiting", "send-exit", "drain", "admit", "drain"]);
    await peer.refused();
    t.diagnostic(JSON.stringify({ revision: 2, operation, events: peer.events, answers: mailbox.answers,
      audio: mailbox.audio, reservations: await rows(), broadcasts: site.effects.broadcasts }));
  } finally {
    mailbox.release.resolve();
    void posting.catch(() => {});
  }
});
