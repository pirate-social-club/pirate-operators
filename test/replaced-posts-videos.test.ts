// Replaced posts: videos and their removal.
// What can fail, and what the cases share, is in fixtures/replaced-posts.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { back, ended, refuse, type Replay, replayOf, site } from "./fixtures/replaced-posts.ts";

test("a video that the network left out comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const state of ["sent", "shown"] as const) {
    const id = await s.unposted();
    let snapshot = await s.mark();
    if (state === "sent") chain.dropNextBroadcast();
    await s.show(id);
    const { hash } = { hash: replayOf((await s.video(id)).videoPost!.operation!).transactionHash };
    for (const restarted of state === "sent" ? [false] : [false, true]) {
      await s.undo(snapshot);
      snapshot = await s.mark();
      if (restarted) s.restart();
      await s.settle(`a video that was ${state}`, async () => await back(s, hash) && (await s.video(id)).state === "ready");
    }
    assert.equal(await s.revision(id), 1n);
  }
  await ended(s);
});

test("a removal that the network left out comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const [state, both, dropped] of [
    ["its removal sent", false, true], ["its removal finished", false, false],
    ["video and removal lost, removal sent", true, true], ["video and removal lost, removal finished", true, false],
  ] as const)
    for (const restarted of [false, true]) {
      const id = await s.unposted();
      let snapshot = await s.mark();
      await s.show(id);
      if (!both) snapshot = await s.mark();
      if (dropped) chain.dropNextBroadcast();
      await s.withdraw(id);
      // The first sweep sends the removal, and the next one confirms it.
      if (!dropped) await s.settle(`${state}: at first`, async () => (await s.video(id)).videoPost!.removed);
      await s.undo(snapshot);
      if (restarted) s.restart();
      await s.settle(state, async () => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed);
      assert.equal((await s.video(id)).videoPost!.hideHistory, undefined, "nothing was signed again");
    }
  await ended(s);
});

test("a video that the contract refuses in its new block comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const state of ["sent", "shown", "removal sent", "removed"] as const) {
    const id = await s.unposted(), snapshot = await s.mark();
    if (state === "sent") chain.dropNextBroadcast();
    await s.show(id);
    if (state === "removal sent" || state === "removed") await s.withdraw(id);
    if (state === "removed") await s.settle("a removal, at first", async () => (await s.video(id)).videoPost!.removed);
    const { operation, hide } = (await s.video(id)).videoPost!;
    await refuse(s, snapshot, [operation!, ...(hide ? [hide] : [])].map((each) => replayOf(each).signedTransaction));
    await s.settle(`a video, ${state}, refused`, async () => (await s.video(id)).videoPost!.operation!.revertedHash);
    assert.equal((await s.video(id)).state, hide ? "withdrawn" : "expired");
    assert.equal(await s.revision(id), 0n);
  }
  await ended(s);
});

test("a removal that the contract refuses in its new block comes to its end", { timeout: 600_000 }, async (t) => {
  const s = await site(t);
  // Only the removal is refused: the video is still there and has to go.
  for (const finished of [false, true]) {
    const id = await s.unposted();
    await s.show(id);
    await s.mine();
    const snapshot = await s.mark();
    await s.withdraw(id);
    if (finished) await s.settle("a removal, at first", async () => (await s.video(id)).videoPost!.removed);
    await refuse(s, snapshot, [replayOf((await s.video(id)).videoPost!.hide!).signedTransaction]);
    assert.equal(await s.revision(id), 1n);
    await s.settle("a refused removal", async () => await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed);
    assert.deepEqual((await s.video(id)).videoPost!.hideHistory?.map(({ reason }) => reason), ["reverted"]);
  }
  await ended(s);
});

test("a video that its author withdrew while it was lost fills its nonce and never shows", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const included of [false, true]) {
    const id = await s.unposted(), snapshot = await s.mark();
    if (!included) chain.dropNextBroadcast();
    // Included, its first delivery already finds it.
    await (included ? s.deliver({ kind: "community-media/1", communityId: s.communityId, mediaId: id }).then(() => {}) : s.show(id));
    const hash = replayOf((await s.video(id)).videoPost!.operation!).transactionHash;
    assert.equal(!!(await s.receipt(hash)), included);
    // The site has seen this one, and then its block is replaced.
    if (included) { await s.mine("0x2"); await s.undo(snapshot); }
    assert.equal((await s.video(id)).videoPost!.transactionHash, included ? hash : undefined);
    await s.withdraw(id, false);
    s.restart();
    let filled = 0;
    await s.settle("a withdrawn video", async () => {
      assert.deepEqual(await s.seen(id), [false, 410], "no visitor sees it");
      const revision = await s.revision(id);
      if (revision === 1n) filled++;
      return revision === 2n && (await s.video(id)).videoPost!.removed;
    });
    assert.ok(filled > 0, "its bytes did fill the nonce before the removal");
    assert.equal(await back(s, hash), true);
    assert.equal((await s.video(id)).state, "withdrawn");
  }
  await ended(s);
});

test("a refused post of earlier settings ends only once its refusal is safe", { timeout: 600_000 }, async (t) => {
  const s = await site(t), { chain } = s;
  for (const kind of ["song", "video", "removal"] as const) {
    let id = "", raw: Replay;
    if (kind === "song") {
      ({ id } = await s.song("sent and not confirmed"));
      raw = replayOf(await s.operation(id));
    } else {
      id = await s.unposted();
      if (kind === "removal") await s.show(id);
      chain.dropNextBroadcast();
      await (kind === "video" ? s.show(id) : s.withdraw(id));
      const { operation, hide } = (await s.video(id)).videoPost!;
      raw = replayOf(kind === "video" ? operation! : hide!);
    }
    chain.releaseSafe();
    await chain.nextRevision();
    s.installPolicy(chain.current().configurationRevision);
    await s.mine();
    const snapshot = await s.mark(), hash = raw.transactionHash;
    const over = async () => {
      if (kind === "song") return await s.phase(id) === "failed";
      const { state, videoPost } = await s.video(id);
      return kind === "video" ? state === "expired" : !!videoPost!.hideHistory;
    };
    await s.settle(`a ${kind} of earlier settings`, async () => (await s.receipt(hash))?.status === "reverted");
    let looks = 0;
    await s.settle(`a refused ${kind}, not safe`, async () => {
      assert.equal(await over(), false, `a ${kind} ended although its refusal can still go`);
      return ++looks > 3;
    });
    await s.undo(snapshot);
    assert.equal(await s.receipt(hash), null);
    s.restart();
    await s.settle(`a refused ${kind}, lost`, async () => (await s.receipt(hash))?.status === "reverted");
    chain.releaseSafe();
    await s.settle(`a refused ${kind}, safe`, over);
    if (kind !== "removal") continue;
    await s.settle("the next removal", async () => {
      assert.deepEqual(await s.seen(id), [false, 410], "the site shows it to nobody meanwhile");
      return await s.revision(id) === 2n && (await s.video(id)).videoPost!.removed;
    });
  }
  await ended(s);
});
