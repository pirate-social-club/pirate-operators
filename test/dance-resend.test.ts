// Offline scheduler boundary. The copied-store tests exercise the member
// command and settlement. Here a seeded hold protects an actual video journal.
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Miniflare } from "miniflare";
import { TransactionReceiptNotFoundError } from "viem";
import { settleCommunity } from "../deploy/linux/community-return-settle.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { preparePosting } from "../packages/community/publication-posting.ts";
import type { ExternalOperation } from "../packages/community/publication-store.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { firstSongRuntime } from "../services/first-song-runtime.ts";
import { freeOutdatedNonce } from "../services/outdated-publisher-nonce.ts";
import { restoreReplacedPosts } from "../services/replaced-posts.ts";
import { clipHost, clipSong } from "./fixtures/published-clips.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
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

// Seed the private review binding only. The public journal, fee, nonce,
// removal and receipt all go through the installed application handlers.
async function copiedWinner(t: test.TestContext, expired = false) {
  const root = await mkdtemp(join(tmpdir(), "dance-resend-"));
  let folder = join(root, "source");
  const open = () => new Miniflare({
    modules: true, compatibilityDate: "2026-08-06",
    script: "export default {fetch(){throw Error('unused')}}",
    d1Databases: ["DB"], d1Persist: join(folder, "db"),
    r2Buckets: ["MEDIA"], r2Persist: join(folder, "media"),
  });
  let runtime = open();
  t.after(async () => {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const f = await web2FirstSongFixture({
    runtime, http: true, localStorage: true, nativeOriginal: true, authorizationVersion: 2,
    song: clipSong, allowsDerivatives: true, historyLimit: 20_000,
    limits: { songs: 30, pinAdds: 300, pinBytes: String(1024 ** 3), recognitionRequests: 300, postFeeWei: "9000000000000000" },
  });
  t.after(f.close);
  const { chain, application: app } = f;
  chain.releaseSafe();
  const author = await f.login();
  await f.publish(author);
  const { unposted, installPolicy, row, config } = await clipHost(f);
  const { communityId } = config, accountId = row.account_id;
  const media = (id: string) => new MediaRepository(app.db, communityId).get(id);
  const mine = () => chain.mine({ method: "anvil_mine", params: ["0x100", "0x0"] });
  async function deliver(mediaId: string) {
    const body = { kind: "community-media/1", communityId, mediaId };
    for (let i = 0; i < 4 && (await media(mediaId)).state !== "ready"; i++) {
      await communityQueue({ messages: [{ body, ack() {}, retry() {} }] } as never, app.env);
      await mine();
    }
  }
  const other = expired ? await unposted() : undefined;
  if (other) await deliver(other);
  const id = await unposted(), review = hashText(id), request = `dance-release:${review}:pass`;
  const key = `communityReturn:dance:${communityId}:${review}`;
  const digest = "0x" + (await media(id)).recordingSha256;
  const mediaId = crypto.randomUUID(), sealedAtMs = Date.now() - (expired ? 8 : 1) * 86_400_000;
  const receipt = { submissionId: review, communityId, accountId, mediaId, mediaRevision: 1,
    sealedAtMs, reviewDeadlineMs: sealedAtMs + 604_800_000 };
  const capture = { version: "pirate.dance/2", captureId: review, communityId,
    learner: { accountId, wallet: author.session.mossAddress }, publication: { kind: "private" } };
  const { db } = app;
  await db.batch([
    db.prepare("UPDATE community_media SET request_id=?1,body=json_set(body,'$.requestId',?1) WHERE id=?2")
      .bind(request, id),
    db.prepare("INSERT INTO dance_captures VALUES(?,?,?,'capture',?,?)")
      .bind(review, communityId, accountId, hashJson(capture), JSON.stringify(capture)),
    db.prepare(`INSERT INTO dance_reviews(review_id,community_id,account_id,media_id,recording_digest,media_json,receipt_json,state)
      VALUES(?,?,?,?,?,?,?,'decision_pending')`).bind(review, communityId, accountId, mediaId, digest,
        JSON.stringify({ communityId, accountId, recordingSha256: digest }), JSON.stringify(receipt)),
    db.prepare("INSERT INTO dance_decision_intents VALUES(?,'pass','{}',?)").bind(review, hashJson({})),
    db.prepare(`INSERT INTO dance_private_video_releases(review_id,community_id,account_id,verdict_command_id,
        choice_revision,show_publicly_if_passed,release_state,released_media_id,recorded_at_ms)
      VALUES(?,?,?,'pass',1,1,'released',?,?)`).bind(review, communityId, accountId, id, sealedAtMs),
  ]);
  chain.dropNextBroadcast();
  await deliver(id);
  const operation = (await media(id)).videoPost!.operation!;
  const { transactionHash: hash, signedTransaction } = replayOf(operation);
  const fee = () => app.db.prepare("SELECT status FROM spending_reservations WHERE reservation_id=?")
    .bind(operation.operation_id + ":fee").first<string>("status");
  const claim = () => app.db.prepare("SELECT guard_id FROM transaction_guards WHERE guard_id LIKE 'publisher:%:nonce:%' AND substr(guard_id,-66)=?")
    .bind(hash).first<string>("guard_id");
  const guard = await claim();
  assert.ok(guard);
  assert.equal(await fee(), "reserved");
  await assert.rejects(chain.client.getTransactionReceipt({ hash }), TransactionReceiptNotFoundError);

  async function restore(generation: string) {
    await runtime.dispose();
    const source = folder;
    folder = join(root, generation);
    await cp(source, folder, { recursive: true });
    const directory = join(folder, "db");
    const files = (await readdir(directory, { recursive: true })).filter(name => {
      if (!name.endsWith(".sqlite")) return false;
      const copy = new DatabaseSync(join(directory, name), { readOnly: true });
      try { return !!copy.prepare("SELECT 1 FROM sqlite_schema WHERE name='dance_reviews'").get(); }
      finally { copy.close(); }
    });
    assert.equal(files.length, 1);
    for (let retry = 0; retry < 2; retry++)
      settleCommunity(join(directory, files[0]!), Date.now(), undefined, generation.repeat(64));
    runtime = open();
    await app.rebind(runtime);
  }
  const tick = async () => {
    await communityScheduled(new Proxy(app.env, {}));
    await mine();
  };
  const held = async () => {
    assert.equal(await claim(), guard);
    assert.equal(await fee(), "reserved");
    const marker = await app.db.prepare("SELECT value FROM karaoke_state WHERE key=?").bind(key).first<string>("value");
    assert.ok(marker);
    const hold = JSON.parse(marker);
    assert.deepEqual([hold.returnId, hold.releaseId, hold.granted], ["2".repeat(64), id, false]);
  };
  return { f, app, chain, author, installPolicy, media, id, other, hash, signedTransaction, key,
    restore, tick, held, fee, mine, receipt };
}

for (const state of ["withdrawn", "revoked"] as const) {
  for (const settings of ["current", "outdated"] as const) {
    test(`copied Dance create stays ${state} until independent inclusion, ${settings}`, async t => {
      const s = await copiedWinner(t);
      const { f, chain, app, id, media, hash } = s;
      if (state === "revoked") {
        await s.restore("1");
        const grant = await app.db.prepare("UPDATE karaoke_state SET value=json_set(value,'$.granted',json('true')) WHERE key=?")
          .bind(s.key).run();
        assert.equal(grant.meta.changes, 1);
        const response = await (await f.login("controller")).write(`/api/media/${id}/revoke`, "POST", "");
        assert.equal(response.status, 204, await response.text());
      } else {
        const response = await s.author.write(`/api/media/${id}`, "DELETE", "");
        assert.equal(response.status, 200, await response.text());
      }
      assert.equal((await media(id)).state, state);
      await s.restore("2");
      if (settings === "outdated") {
        await chain.nextRevision();
        s.installPolicy(chain.current().configurationRevision);
      }
      await s.mine();
      const before = f.effects.broadcasts;
      await s.tick();
      assert.equal(f.effects.broadcasts, before, "never resend a removed Dance create");
      await s.held();
      assert.equal((await app.fetch(`/api/media/${id}/playback`)).status, 410);

      // Bypass the site's gateway. A previously lost send may still arrive.
      assert.equal(await chain.client.sendRawTransaction({ serializedTransaction: s.signedTransaction }), hash);
      const result = await chain.client.waitForTransactionReceipt({ hash });
      assert.equal(result.status, settings === "current" ? "success" : "reverted");
      await s.mine();
      for (let i = 0; i < 8 && !(await media(id)).videoPost?.removed; i++) await s.tick();
      const record = await media(id), journal = record.videoPost!;
      assert.equal(record.state, state);
      assert.equal(await s.fee(), "settled");
      assert.equal(journal.removed, true);
      assert.ok(!chain.broadcastTransactions.includes(s.signedTransaction));
      if (settings === "current") {
        assert.equal(journal.transactionHash, hash);
        const hide = replayOf(journal.hide!);
        assert.equal((await chain.client.getTransactionReceipt({ hash: hide.transactionHash })).status, "success");
      } else {
        assert.equal((journal.operation as { revertedHash?: string }).revertedHash, hash);
        assert.equal(journal.hide, undefined);
      }
    });
  }
}

test("after seven days an uncertain Dance nonce still blocks another member's post and an unrelated hide", async t => {
  const s = await copiedWinner(t, true);
  const { f, chain, app } = s;
  assert.ok(Date.now() > s.receipt.reviewDeadlineMs);
  await s.restore("2");
  const before = f.effects.broadcasts;
  await s.tick();
  await s.held();
  const config = chain.current();
  const posting = firstSongRuntime(app.env, config, async () => config, app.deployment).posting;
  const source = (await s.media(s.other!)).videoPost!;
  assert.ok(source.transactionHash);
  const member = await f.login("other");
  const response = await app.fetch("/api/session", { headers: { cookie: member.cookie } });
  const { authorId } = await response.json() as { authorId: string };
  assert.ok(authorId && authorId !== source.authorId);
  for (const revision of [1, 2] as const) {
    const postId = revision === 1 ? hashText("another post") : source.postId;
    const request = { publication: { communityId: config.communityId, configurationRevision: config.configurationRevision,
      postId, authorId: revision === 1 ? authorId : source.authorId,
      manifestURI: source.manifest.uri, manifestSha256: source.manifest.sha256 } };
    await assert.rejects(preparePosting({
      operation_id: hashJson({ postId, revision }), job_id: revision === 1 ? crypto.randomUUID() : s.other!,
      request_json: JSON.stringify(request), request_hash: hashJson(request), step: "publication", status: "planned",
      prepared_json: null, result_json: null, provider_id: null,
    }, { ...posting, videoRevision: revision, hideSource: revision === 2 ? source : undefined },
    async () => assert.fail("blocked before signing")), /publication_nonce_conflict/);
  }
  assert.equal(f.effects.broadcasts, before);
  await s.held();
});

for (const claimed of [true, false]) {
  test(`withdrawal during the last Dance resend check, ${claimed ? "claimed" : "before claim"}`, async t => {
    const s = await site(t), id = await s.unposted();
    await s.db.prepare("UPDATE community_media SET request_id=?1,body=json_set(body,'$.requestId',?1) WHERE id=?2")
      .bind(`dance-release:${hashText(id)}:pass`, id).run();
    s.chain.dropNextBroadcast();
    await s.show(id);
    const operation = (await s.video(id)).videoPost!.operation!;
    const { transactionHash: hash } = replayOf(operation);
    if (!claimed) {
      await s.unclaim(hash);
      await s.chain.nextRevision();
      s.installPolicy(s.chain.current().configurationRevision);
    }
    await s.mine();
    const { env, deployment } = s.f.application;
    const posting = firstSongRuntime(env, s.chain.current(), async () => s.chain.current(), deployment).posting;
    const before = s.effects.broadcasts;
    let checks = 0;
    const ports = { ...posting, beforeBroadcast: async (op: ExternalOperation) => {
      await posting.beforeBroadcast!(op);
      if (++checks === 2) await s.withdraw(id, false);
    } };
    await (claimed ? restoreReplacedPosts(ports) : freeOutdatedNonce(ports));
    assert.equal((await s.video(id)).state, "withdrawn");
    assert.equal(s.effects.broadcasts, before, "removal won before dispatch");
    assert.equal(await s.receipt(hash), null);
    assert.equal(await s.feeOf(operation), "reserved");
    const owner = await s.db.prepare("SELECT 1 FROM transaction_guards WHERE guard_id LIKE 'publisher:%:nonce:%' AND substr(guard_id,-66)=?")
      .bind(hash).first();
    assert.equal(!!owner, claimed);
  });
}
