// Replaced posts: taken nonces, paid posts, returned copies and
// missing files.
// What can fail, and what the cases share, is in fixtures/replaced-posts.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { back, ended, feedOf, publicationOf, refuse, replayOf, site, type Video } from "./fixtures/replaced-posts.ts";

test("a post whose nonce the removal of another video took comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain, db } = s;
  /** Another video, and the wish to remove it at once after the next post. */
  const shown = async () => {
    const id = await s.unposted();
    await s.show(id);
    await s.mine();
    assert.equal(await s.revision(id), 1n);
    return id;
  };
  const gone = async (id: string) => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed;
  for (const noted of [false, true])
    for (const outdated of [false, true]) {
      const old = await shown(), id = await s.unposted(), what = `a video, ${noted ? "" : "not "}noted${outdated ? ", outdated" : ""}`;
      chain.dropNextBroadcast();
      await s.show(id);
      const first = (await s.video(id)).videoPost!.operation!;
      await s.unclaim(replayOf(first).transactionHash, id, noted);
      await s.withdraw(old);
      if (outdated) {
        await chain.nextRevision();
        s.installPolicy(chain.current().configurationRevision);
      }
      s.restart();
      await s.settle(`${what}: the removal`, () => gone(old));
      if (outdated) {
        await s.settle(what, async () => (await s.video(id)).state === "expired" && (await s.video(id)).videoPost!.removed);
        assert.equal(await s.revision(id), 0n);
        continue;
      }
      await s.settle(what, async () => (await s.video(id)).state === "ready");
      assert.equal(await s.revision(id), 1n);
      const { gasUsed, effectiveGasPrice } = (await s.receipt(replayOf((await s.video(id)).videoPost!.operation!).transactionHash))!;
      assert.deepEqual(await s.fees(id), ["0", (gasUsed * effectiveGasPrice).toString()], "only the one that was sent is paid for");
      assert.equal(await s.receipt(replayOf(first).transactionHash), null);
      await s.withdraw(id);
      await s.settle(`${what}: and it can be removed`, () => gone(id));
    }

  const old = await shown(), song = await s.song("sent and not confirmed");
  await s.unclaim(song.hash);
  await s.withdraw(old);
  await s.settle("the removal", () => gone(old));
  await s.settle("a song", async () => await s.phase(song.id) === "failed");
  assert.equal((await s.view(song.id)).errorCode, "publication_nonce_taken");
  const { status, fee, actual } = await s.operation(song.id);
  assert.deepEqual([status, fee, actual], ["failed", "settled", "0"]);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM spending_reservations WHERE asset='post_fee_wei' AND status='reserved'").first<number>("n")), 0);
  await ended(s);
});

test("a removal that the chain has and a returned copy does not know comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { db } = s;
  for (const withdrawn of [true, false]) {
    const id = await s.unposted();
    await s.show(id);
    await s.mine();
    const row = (await db.prepare("SELECT * FROM community_media WHERE id=?").bind(id).first<Record<string, string | number>>())!;
    await s.withdraw(id);
    await s.settle("the removal, at first", async () => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed);
    const hide = (await s.video(id)).videoPost!.hide!;
    // The copy is older than the signed removal.
    const record = { ...JSON.parse(String(row.body)), ...(withdrawn ? { state: "withdrawn", erasePending: true } : {}) },
      columns = Object.entries({ ...row, state: record.state, body: JSON.stringify(record) }).filter(([name]) => name !== "id");
    await db.batch([
      db.prepare(`UPDATE community_media SET ${columns.map(([name]) => `${name}=?`).join(",")} WHERE id=?`).bind(...columns.map(([, value]) => value), id),
      db.prepare("DELETE FROM transaction_guards WHERE substr(guard_id,-66)=?").bind(replayOf(hide).transactionHash),
    ]);
    s.restart();
    const sent = s.effects.broadcasts;
    if (!withdrawn) assert.equal((await s.author.write(`/api/media/${id}`, "DELETE", "")).status, 200);
    await s.settle(`a returned copy, ${withdrawn ? "withdrawn before" : "removed after"}`, async () => {
      const { videoPost, erasePending } = await s.video(id) as Video & { erasePending?: boolean };
      return videoPost!.removed && erasePending === false;
    });
    assert.equal(s.effects.broadcasts, sent, "nothing is signed or sent again");
    assert.equal(await s.revision(id), 2n);
  }
  await ended(s);
});

test("a video that was paid for and not recorded when its block went comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  for (const restarted of [false, true]) {
    const id = await s.unposted(), snapshot = await s.mark(), readable = s.unreadable();
    await s.show(id);
    const { operation, transactionHash } = (await s.video(id)).videoPost!, hash = replayOf(operation!).transactionHash;
    assert.deepEqual([(await s.video(id)).state, transactionHash, await s.feeOf(operation!)], ["publishing", undefined, "settled"]);
    await s.undo(snapshot);
    assert.equal(await s.receipt(hash), null);
    if (restarted) s.restart();
    await s.settle("the paid video", () => back(s, hash));
    readable();
    await s.settle("the paid video, shown", async () => (await s.video(id)).state === "ready");
    assert.equal(await s.revision(id), 1n);
  }
  await ended(s);
});

test("a removal that was paid for and not recorded when its block went comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  for (const restarted of [false, true]) {
    const id = await s.unposted();
    await s.show(id);
    const snapshot = await s.mark(), removable = s.unremovable();
    await s.withdraw(id);
    const hide = (await s.video(id)).videoPost!.hide!;
    await s.settle("the fee of a removal", async () => await s.feeOf(hide) === "settled");
    assert.notEqual((await s.video(id)).videoPost!.removed, true);
    await s.undo(snapshot);
    assert.equal(await s.revision(id), 1n);
    if (restarted) s.restart();
    await s.settle("the paid removal", async () => await s.revision(id) === 2n);
    removable();
    await s.settle("the paid removal, recorded", async () => (await s.video(id)).videoPost!.removed);
    assert.equal((await s.video(id)).videoPost!.hideHistory, undefined, "nothing was signed again");
  }
  await ended(s);
});

test("a removal that was paid for and not recorded, and then refused, comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  for (const restarted of [false, true]) {
    const id = await s.unposted();
    await s.show(id);
    await s.mine();
    const snapshot = await s.mark(), removable = s.unremovable();
    await s.withdraw(id);
    const hide = (await s.video(id)).videoPost!.hide!, paid = () => s.db.prepare("SELECT actual FROM spending_reservations WHERE reservation_id=?")
      .bind(hide.operation_id + ":fee").first<string>("actual");
    await s.settle("the fee of a removal", async () => await s.feeOf(hide) === "settled");
    assert.notEqual((await s.video(id)).videoPost!.removed, true);
    const first = await paid();
    await refuse(s, snapshot, [replayOf(hide).signedTransaction]);
    if (restarted) s.restart();
    removable();
    await s.settle("the refused removal", async () => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed);
    const refusal = (await s.receipt(replayOf(hide).transactionHash))!, cost = (refusal.gasUsed * refusal.effectiveGasPrice).toString();
    assert.equal(refusal.status, "reverted");
    assert.notEqual(cost, first, "the two blocks cost something different");
    assert.equal(await paid(), cost, "the owner's limit counts what the chain charged");
  }
  await ended(s);
});

test("a returned copy that knows only a refused removal is done once the files are removed", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { db } = s, id = await s.unposted();
  await s.show(id);
  await s.mine();
  const snapshot = await s.mark();
  await s.withdraw(id);
  const refused = (await s.video(id)).videoPost!.hide!;
  await refuse(s, snapshot, [replayOf(refused).signedTransaction]);
  const row = (await db.prepare("SELECT * FROM community_media WHERE id=?").bind(id).first<Record<string, string | number>>())!,
    { results: settled } = await db.prepare("SELECT guard_id FROM transaction_guards WHERE guard_id LIKE 'settled-posts:%'").all<{ guard_id: string }>();
  assert.notEqual(JSON.parse(String(row.body)).videoPost.removed, true);
  await s.settle("the next removal", async () => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed);
  const next = (await s.video(id)).videoPost!.hide!;
  assert.notEqual(replayOf(next).transactionHash, replayOf(refused).transactionHash);
  // The copy is older than the second signed removal.
  const columns = Object.entries(row).filter(([name]) => name !== "id");
  await db.batch([
    db.prepare(`UPDATE community_media SET ${columns.map(([name]) => `${name}=?`).join(",")} WHERE id=?`).bind(...columns.map(([, value]) => value), id),
    db.prepare("DELETE FROM transaction_guards WHERE substr(guard_id,-66)=?").bind(replayOf(next).transactionHash),
    db.prepare("DELETE FROM transaction_guards WHERE guard_id LIKE 'settled-posts:%'"),
    ...settled.map(({ guard_id }) => db.prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1)").bind(guard_id)),
  ]);
  s.restart();
  const sent = s.effects.broadcasts, removable = s.unremovable();
  let looks = 0;
  await s.settle("a removal without its files", async () => {
    assert.notEqual((await s.video(id)).videoPost!.removed, true, "a file is still stored");
    return ++looks > 4;
  });
  removable();
  await s.settle("a removal with its files", async () => {
    const { videoPost, erasePending } = await s.video(id) as Video & { erasePending?: boolean };
    return videoPost!.removed && erasePending === false;
  });
  assert.equal(s.effects.broadcasts, sent, "nothing is signed or sent again");
  assert.equal(await s.revision(id), 2n);
  // The copy does not know the last nonce that the chain has used. After the
  // next song it does, and then nothing is left behind.
  assert.equal(await s.phase((await s.song("published")).id), "published", "and the next song is posted");
  await s.quiet();
});

test("a signed song whose files are gone waits for them, or leaves its nonce to the next post", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { contents } = s.chain, feed = () => feedOf(s);
  for (const claimed of [true, false]) {
    const { id, hash } = await s.song("sent and not confirmed");
    assert.equal(await s.receipt(hash), null);
    if (!claimed) await s.unclaim(hash);
    const { manifestURI, postId } = await publicationOf(s, id),
      manifest = Buffer.from(contents.get(manifestURI.slice(7))!).toString();
    const files = [manifestURI, ...manifest.match(/ipfs:\/\/[A-Za-z0-9]+/g)!].map((uri) => uri.slice(7));
    assert.ok(files.length > 1 && files.every((cid) => contents.has(cid)));
    const kept = files.map((cid) => [cid, contents.get(cid)!] as const);
    for (const cid of files) contents.delete(cid);
    s.restart();
    if (claimed) {
      let looks = 0;
      await s.settle("a song without files", async () => {
        assert.equal(await s.receipt(hash), null, "it is not sent without its files");
        await feed();
        return ++looks > 4;
      });
      for (const [cid, bytes] of kept) contents.set(cid, bytes);
      await s.settle("the song with its files", () => back(s, hash));
      await s.settle("its receipt", async () => (await s.operation(id)).status === "confirmed");
      assert.equal((await s.operation(id)).fee, "settled");
      await s.settle("the song itself", async () => await s.phase(id) === "published");
    }
    const next = await s.song("published");
    assert.equal(await s.phase(next.id), "published", "and the next song is posted");
    if (!claimed) {
      await s.settle("a song without files that lost its nonce", async () => await s.phase(id) === "failed");
      assert.equal((await s.view(id)).errorCode, "publication_nonce_taken");
      assert.equal(await s.receipt(hash), null);
    }
    const nextPost = (await s.view(next.id) as { postId?: string }).postId!, shown = await feed();
    assert.ok(shown.includes(nextPost), "the feed shows the next song");
    assert.equal(shown.includes(postId), claimed, "and the other one only with its files");
  }
  await ended(s);
});
