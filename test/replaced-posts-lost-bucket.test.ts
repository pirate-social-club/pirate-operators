// Replaced posts: songs whose storage is gone.
// What can fail, and what the cases share, is in fixtures/replaced-posts.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { parseTransaction } from "viem";
import { publisherNonce } from "../packages/community/publisher-nonce.ts";
import { communityScheduled } from "../services/community-application.ts";
import { back, ended, feedOf, publicationOf, site } from "./fixtures/replaced-posts.ts";

for (const state of ["lost", "lost, with the site stopped before its last send", "lost, under an earlier permission", "never sent", "on the chain already"] as const)
  test(`a song whose bucket is gone ends: ${state}`, { timeout: 600_000 }, async (t) => {
    const earlier = state === "lost, under an earlier permission",
      s = await site(t, earlier ? { nativeOriginal: false, ownerWindowSeconds: 120 } : {}), { chain } = s,
      { expiresAt } = s.f.application.grant, { id, hash, raw } = await s.song("sent and not confirmed"),
      { postId } = await publicationOf(s, id), sent = state !== "never sent";
    if (earlier) {
      const left = expiresAt * 1000 - Date.now();
      assert.ok(left > 0, "SETUP TOO SLOW: the song was lost only after the end. Nothing was tested.");
      await new Promise((resolve) => setTimeout(resolve, left + 1000));
      await s.f.installOwnerWindow({ validFrom: expiresAt, expiresAt: expiresAt + 3600 });
    }
    if (!sent) await s.unclaim(hash);
    if (state === "on the chain already") assert.equal((await s.include(raw)).status, "success");
    await s.f.replaceStorage();
    s.restart();
    if (state === "lost") chain.slowDocuments.set((await publicationOf(s, id)).manifestURI.slice(7), 9_000);
    if (state === "lost, with the site stopped before its last send") {
      chain.dropNextBroadcast();
      await s.settle("the song", async () => await s.phase(id) === "failed");
      assert.equal(await s.receipt(hash), null);
      s.restart();
    }
    const over = async () => await s.phase(id) === "failed" && (await s.operation(id)).fee === "settled" && (!sent || await back(s, hash));
    await s.settle("the song whose bucket is gone", over);
    assert.equal((await s.view(id)).errorCode, "publication_storage_replaced");
    const included = await s.receipt(hash), { status, actual } = await s.operation(id);
    assert.deepEqual([status, actual, !!included],
      ["failed", included ? (included.gasUsed * included.effectiveGasPrice).toString() : "0", sent]);
    assert.equal((await feedOf(s)).includes(postId), false, "nobody is shown it");

    const again = await s.song("published"), shown = await feedOf(s);
    await s.published(again.id);
    assert.ok(shown.includes((await publicationOf(s, again.id)).postId), "its author posts it again");
    assert.equal(shown.includes(postId), false);
    await s.quiet();
    assert.deepEqual([(await s.operation(id)).status, (await s.operation(id)).actual], ["failed", actual], "it stays ended and is paid for once");
  });

// Ways to fail: the site stops between the fee and the end of the song, or the song's
// own run takes it back while the chain is asked. Then a song goes out with its fee
// booked as 0, or one that goes out is called lost.
for (const happens of ["the site stops after the first write", "its own run has it again"] as const)
  test(`an unsent song of a gone bucket keeps its fee true when ${happens}`, { timeout: 600_000 }, async (t) => {
    const s = await site(t), { db, chain, f: { application: { env } } } = s,
      { id, hash, raw } = await s.song("sent and not confirmed"), kept = [...chain.contents];
    await feedOf(s); // The index has the earlier songs, so the tick ends only this one.
    await s.unclaim(hash);
    await s.f.replaceStorage();
    await communityScheduled(env).catch(() => {}); // The first look.
    assert.notEqual(await s.phase(id), "failed");
    await s.minutesPass();

    // The write that ends the song or settles its fee, whichever is first.
    let asked: string[] = [], met: string | null | undefined, stopped = false;
    const alive = () => { if (stopped) throw new Error("the site has stopped"); },
      DB = {
        prepare(query: string) { alive(); asked.push(query); return db.prepare(query); },
        withSession(constraint?: string) { alive(); return db.withSession(constraint); },
        async batch(statements: D1PreparedStatement[]) {
          alive();
          const first = met === undefined && asked.some((query) => /SET status='(settled|failed)'/.test(query));
          asked = [];
          if (first) met = await db.prepare("SELECT lease_token FROM publication_jobs WHERE job_id=? AND lease_until<=?")
            .bind(id, Date.now() + 60_000).first<string>("lease_token");
          if (first && happens === "its own run has it again") {
            await db.prepare("UPDATE publication_jobs SET lease_token='own-run',lease_until=? WHERE job_id=?").bind(Date.now() + 180_000, id).run();
            await publisherNonce(db.withSession("first-primary"), chain.current().publisher, parseTransaction(raw).nonce!).claim(hash, "observe").run();
          }
          const results = await db.batch(statements);
          if (first && happens === "the site stops after the first write") stopped = true;
          return results;
        },
      } as unknown as D1Database;
    await communityScheduled({ ...env, DB }).catch(() => {});
    assert.equal(met, "files-lost:" + id, "the tick had taken this song to end it");
    const ends = happens === "the site stops after the first write";
    if (ends) for (const [cid, bytes] of kept) chain.contents.set(cid, bytes);
    else {
      assert.notEqual(await s.phase(id), "failed", "a song that its own run has is not called lost");
      assert.equal((await s.operation(id)).fee, "reserved");
    }
    s.restart();
    await s.settle("the song", async () => await s.phase(id) === "failed" && (await s.operation(id)).fee === "settled" && (ends || await back(s, hash)));
    const included = await s.receipt(hash);
    assert.equal(!!included, !ends, "it goes out only if its own run claimed the nonce");
    assert.equal((await s.operation(id)).actual, included ? (included.gasUsed * included.effectiveGasPrice).toString() : "0");
    assert.equal((await s.view(id)).errorCode, "publication_storage_replaced");
    await s.published((await s.song("published")).id);
  });

test("a song whose sound alone cannot be read goes out all the same", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { contents } = s.chain, { id, hash } = await s.song("sent and not confirmed"),
    { manifestURI, postId } = await publicationOf(s, id), { media } = JSON.parse(Buffer.from(contents.get(manifestURI.slice(7))!).toString()) as { media: { role: string; uri: string }[] },
    cid = media.find(({ role }) => role === "audio")!.uri.slice(7), bytes = contents.get(cid)!;
  contents.delete(cid);
  s.restart();
  await s.settle("the song without its sound", () => back(s, hash));
  await feedOf(s);
  contents.set(cid, bytes);
  await s.settle("the song itself", async () => await s.phase(id) === "published");
  await s.published(id);
  assert.ok((await feedOf(s)).includes(postId), "the feed shows it");
  await ended(s);
});
