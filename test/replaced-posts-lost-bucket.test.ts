// Replaced posts: songs whose storage is gone.
// What can fail, and what the cases share, is in fixtures/replaced-posts.ts.
import assert from "node:assert/strict";
import test from "node:test";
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
