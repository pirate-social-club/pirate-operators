// Offline scheduler boundary. The copied-store tests exercise the member
// command and settlement. Here a seeded hold protects an actual video journal.
import assert from "node:assert/strict";
import test from "node:test";
import { hashText } from "../packages/community/common.ts";
import { communityScheduled } from "../services/community-application.ts";
import { replayOf, site } from "./fixtures/replaced-posts.ts";

for (const scenario of ["current", "outdated", "already sent"] as const) {
  test(`held Dance creation at a claimed nonce, ${scenario}`, async t => {
    const s = await site(t);
    const { db, chain, communityId } = s;
    const id = await s.unposted();
    const review = hashText(id);
    const request = `dance-release:${review}:pass`;
    await db.prepare("UPDATE community_media SET request_id=?1,body=json_set(body,'$.requestId',?1) WHERE id=?2")
      .bind(request, id).run();
    chain.dropNextBroadcast();
    await s.show(id);
    const operation = (await s.video(id)).videoPost!.operation!;
    const { transactionHash: hash, signedTransaction } = replayOf(operation);
    assert.equal(await s.feeOf(operation), "reserved");
    assert.equal(await s.receipt(hash), null);
    assert.ok(await db.prepare("SELECT 1 FROM transaction_guards WHERE guard_id LIKE 'publisher:%:nonce:%' AND substr(guard_id,-66)=?")
      .bind(hash).first());
    const key = `communityReturn:dance:${communityId}:${review}`;
    await db.prepare(`INSERT INTO karaoke_state(key,value)
      SELECT ?,json_object('returnId',?,'accountId',account_id,'choiceRevision',1,'releaseId',id,
        'digest','0x'||json_extract(body,'$.recordingSha256'),'granted',json('false'))
      FROM community_media WHERE id=?`).bind(key, "1".repeat(64), id).run();
    if (scenario === "outdated") {
      await chain.nextRevision();
      s.installPolicy(chain.current().configurationRevision);
    }
    if (scenario === "already sent") await s.include(signedTransaction);
    await s.mine();
    const before = s.effects.broadcasts;
    const env = new Proxy(s.f.application.env, {});
    await s.minutesPass();
    await communityScheduled(env);
    assert.equal(s.effects.broadcasts, before, "the scheduler must not resend a held Dance video");
    if (scenario === "already sent") {
      await s.show(id);
      assert.equal((await s.video(id)).videoPost?.transactionHash, hash);
      assert.equal(s.effects.broadcasts, before);
      await s.withdraw(id);
      await s.settle("withdraw observed video", async () => (await s.video(id)).videoPost?.removed);
      assert.equal(await s.revision(id), 2n);
      return;
    }
    assert.equal(await s.feeOf(operation), "reserved");
    assert.equal(await s.receipt(hash), null);
    await db.prepare("UPDATE karaoke_state SET value=json_set(value,'$.granted',json('true')) WHERE key=?")
      .bind(key).run();
    await s.minutesPass();
    await communityScheduled(env);
    await s.mine();
    assert.equal(s.effects.broadcasts, before + 1);
    assert.equal((await s.receipt(hash))?.status, scenario === "current" ? "success" : "reverted");
  });
}
