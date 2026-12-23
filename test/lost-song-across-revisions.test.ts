// A song whose transaction was lost before the configuration changed.
//
// Ways this can fail:
// - its nonce stays taken, so nobody can post on the site any more;
// - it is posted all the same, or signed again without its author;
// - it is closed before a receipt proves that it was refused, or its fee stays held;
// - its author is refused the same recording because of their own lost song.
import assert from "node:assert/strict";
import test from "node:test";
import { communityScheduled } from "../services/community-application.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

test("a lost song ends after a new revision and its author can post it again", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { env, db } = f.application,
    owner = await f.login();
  f.chain.dropNextBroadcast();
  const lost = await f.publish(owner, { stopWhenPostUnconfirmed: true }),
    operation = async () =>
      (await db
        .prepare("SELECT operation_id,status,prepared_json,error_code FROM external_operations WHERE job_id=? AND step='publication'")
        .bind(lost.jobId)
        .first<{ operation_id: string; status: string; prepared_json: string; error_code: string | null }>())!,
    job = () =>
      db
        .prepare("SELECT phase,error_code FROM publication_jobs WHERE job_id=?")
        .bind(lost.jobId)
        .first<{ phase: string; error_code: string | null }>(),
    signed = await operation(),
    hash = JSON.parse(signed.prepared_json).replay.transactionHash;
  assert.equal(lost.job.phase, "uncertain");
  await assert.rejects(f.chain.client.getTransaction({ hash }), "the chain never saw it");
  await f.chain.nextRevision();

  const lines: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => { lines.push(String(line)); });
  const sent = f.chain.effects.broadcasts;
  for (let run = 0; run < 5 && (await job())?.phase !== "failed"; run++) {
    // Other work of the run may report its own errors.
    await communityScheduled(env).catch(() => {});
    await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
  }
  assert.deepEqual(await job(), { phase: "failed", error_code: "publication_configuration_outdated" });
  assert.equal((await f.chain.client.getTransactionReceipt({ hash })).status, "reverted");
  assert.equal(f.chain.effects.broadcasts - sent, 1, "the same bytes, once");
  assert.equal((await operation()).prepared_json, signed.prepared_json);
  assert.equal(lines.filter((line) => line.includes("publication_bytes_resent")).length, 1);
  const fee = await db
    .prepare("SELECT status,actual FROM spending_reservations WHERE reservation_id=?")
    .bind(signed.operation_id + ":fee")
    .first<{ status: string; actual: string }>();
  assert.equal(fee?.status, "settled");
  assert.ok(BigInt(fee.actual) > 0n, "its real cost");

  const again = await f.publish(owner);
  assert.equal(again.job.phase, "published");
  assert.notEqual(again.jobId, lost.jobId);
});
