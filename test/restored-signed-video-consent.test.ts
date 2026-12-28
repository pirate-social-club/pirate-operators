// A public video that was signed, and not yet noted as sent, when the copy was
// made. The simulated chain survives the loss of the site; the copy does not
// know what the lost server did after it. Ways this can fail:
// - the returned site sends the copied bytes, although the author withdrew;
// - the lost server posted them, and the site posts again or never shows them;
// - another post took their nonce and the lost server signed the same post again:
//   the site takes the first hash's absence for the post's, and a withdrawal
//   leaves the post on the chain, or waits for ever;
// - that second signature reaches the chain only after the return;
// - the author's removal was finished, and the video stays in processing and
//   keeps the author's place until it is withdrawn again;
// - a removal that no safe block has yet is missed for good;
// - a success that the network then drops is written down as final, with its cost;
// - the contract refused the post, and its withdrawal can never be finished;
// - any of these is lost with a second return, a restart or a repeated run.
import assert from "node:assert/strict";
import test from "node:test";
import { parseTransaction, type Hex, type TransactionSerializedLegacy } from "viem";
import { postsAbi } from "../packages/community/post-chain.ts";
import type { MediaStatus } from "../packages/community-media/contracts.ts";
import { videoSite } from "./fixtures/restored-video-consent.ts";
import { REFUSES } from "./fixtures/replaced-posts.ts";

type Site = Awaited<ReturnType<typeof videoSite>>;
type Login = Site["author"];
type Operation = { operation_id: string; prepared_json: string; retryAt?: number | null; revertedHash?: string };
const replayOf = (operation: Operation) => (JSON.parse(operation.prepared_json) as {
  replay: { transactionHash: Hex; signedTransaction: TransactionSerializedLegacy };
}).replay;
const createOf = async (site: Site, id: string) =>
  (await site.record(id)).videoPost!.operation as Operation;

/** Stops the site after it signed a clip: before it holds the fee, or when the
 * fee is held and the send is about to be noted. Neither sent anything. */
async function signed(site: Site, stop: "before its fee" | "before its send") {
  const { app, clips, f, record } = site, sent = f.effects.broadcasts;
  const id = await clips.unposted();
  await app.db.prepare(stop === "before its fee"
    ? `CREATE TRIGGER stopped_site BEFORE INSERT ON spending_reservations
       WHEN NEW.asset='post_fee_wei' BEGIN SELECT RAISE(ABORT,'stopped'); END`
    : `CREATE TRIGGER stopped_site BEFORE UPDATE ON community_media
       WHEN json_type(NEW.body,'$.videoPost.operation.retryAt')='integer' BEGIN SELECT RAISE(ABORT,'stopped'); END`).run();
  await site.process(id);
  await app.db.prepare("DROP TRIGGER stopped_site").run();
  const saved = await record(id), create = await createOf(site, id);
  assert.equal(saved.state, "publishing");
  assert.equal(create.retryAt, null);
  assert.equal(saved.videoPost!.transactionHash, undefined);
  assert.equal(f.effects.broadcasts, sent);
  assert.equal((await fee(site, create))?.status, stop === "before its fee" ? undefined : "reserved");
  return { id, saved, create, ...replayOf(create) };
}

const fee = (site: Site, { operation_id }: Operation) => site.app.db
  .prepare("SELECT status,actual FROM spending_reservations WHERE reservation_id=? AND asset='post_fee_wei'")
  .bind(operation_id + ":fee").first<{ status: string; actual: string | null }>();
const mine = (site: Site, blocks: Hex) => site.f.chain.mine({ method: "anvil_mine", params: [blocks, "0x0"] });
const receiptOf = (site: Site, hash: Hex) => site.f.chain.client.getTransactionReceipt({ hash });

/** What the chain has of this video's post, oldest first. */
async function revisions(site: Site, id: string) {
  const { communityId, postsContract: address } = site.clips.config;
  const { postId } = (await site.record(id)).videoPost!;
  const logs = await site.f.chain.client.getLogs({
    address, event: postsAbi[3], args: { communityId, postId }, fromBlock: 0n, toBlock: "latest", strict: true,
  });
  return logs.map(({ args }) => args.revision);
}

async function until(site: Site, what: string, over: () => Promise<unknown>) {
  for (let run = 0; run < 12; run++) {
    if (await over()) return;
    await site.sweep();
  }
  assert.fail(`${what} does not end`);
}

/** Another post of the community takes the next nonce. */
async function otherPost(site: Site) {
  const id = await site.clips.unposted();
  await site.process(id);
  await mine(site, "0x2");
  return id;
}

/** The network does this, not the site. */
async function include(site: Site, serializedTransaction: Hex) {
  const { client } = site.f.chain;
  const hash = await client.sendRawTransaction({ serializedTransaction });
  return client.waitForTransactionReceipt({ hash });
}

async function withdraw(author: Login, id: string) {
  const response = await author.write(`/api/media/${id}`, "DELETE", "");
  assert.equal(response.status, 200, await response.clone().text());
}
async function statusOf(site: Site, author: Login, id: string) {
  const response = await site.app.fetch(`/api/media/${id}`, { headers: { cookie: author.cookie } });
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as MediaStatus;
}
async function unseen(site: Site, id: string) {
  const { listed, playback } = await site.visible(id);
  assert.equal(listed, false);
  assert.ok(playback === 409 || playback === 410, String(playback));
}
const erased = async (site: Site, id: string) => {
  const { state, erasePending } = await site.record(id);
  return state === "withdrawn" && erasePending === false;
};

test("a signed video that the lost server never sent is not sent after a return", { timeout: 600_000 }, async t => {
  const site = await videoSite(t), { f, record, sweep, effects } = site;
  const held = [await signed(site, "before its fee"), await signed(site, "before its send")];
  const before = await effects();
  const restore = await site.copy();
  for (const { id } of held) await withdraw(site.author, id);
  await restore({ repeatSettle: true });

  // Its nonce is still open, so nothing is known yet, whatever runs again.
  await sweep();
  for (const { id } of held) await site.process(id);
  await site.restart();
  await sweep();
  await (await site.copy())({ repeatSettle: true });
  await sweep();
  assert.deepEqual(await effects(), before);
  const author = await f.login();
  for (const { id, saved, create } of held) {
    assert.equal((await record(id)).state, "publishing");
    assert.deepEqual((await record(id)).videoPost, saved.videoPost);
    assert.notEqual((await fee(site, create))?.status, "settled");
    await unseen(site, id);
    const retry = await author.write(`/api/media/${id}/retry`, "POST", "");
    assert.equal(retry.status, 409, await retry.clone().text());
  }

  const other = await otherPost(site);
  for (const { id, saved, create } of held) {
    await until(site, "a video that can no longer be posted", async () => (await record(id)).state === "failed");
    assert.deepEqual((await record(id)).videoPost, saved.videoPost);
    const status = await statusOf(site, author, id);
    assert.equal(status.error, "media_public_consent_required");
    assert.equal(status.canRetry, false);
    assert.deepEqual(await fee(site, create),
      id === held[0]!.id ? null : { status: "settled", actual: "0" });
  }
  await until(site, "the other video", async () => (await record(other)).state === "ready");
  for (const { id } of held) {
    await withdraw(author, id);
    await until(site, "its withdrawal", () => erased(site, id));
    assert.deepEqual(await revisions(site, id), []);
  }
  assert.equal(f.effects.broadcasts, before.broadcasts + 1);
});

test("a video that the lost server posted is found, not posted again, and can be taken down", { timeout: 600_000 }, async t => {
  const site = await videoSite(t), { f, record } = site;
  const { id, create, transactionHash } = await signed(site, "before its send");
  const restore = await site.copy();
  await until(site, "the post on the lost server", async () => (await record(id)).state === "ready");
  await mine(site, "0x40");
  const sent = f.effects.broadcasts;
  await restore({ repeatSettle: true });
  await until(site, "the posted video", async () => (await record(id)).state === "ready");
  assert.equal((await record(id)).videoPost!.transactionHash, transactionHash);
  const { gasUsed, effectiveGasPrice } = await receiptOf(site, transactionHash);
  assert.deepEqual(await fee(site, create), { status: "settled", actual: (gasUsed * effectiveGasPrice).toString() });
  assert.deepEqual(await site.visible(id), { listed: true, playback: 200 });
  assert.equal(f.effects.broadcasts, sent);

  await withdraw(await f.login(), id);
  await until(site, "its removal", () => erased(site, id));
  assert.deepEqual(await revisions(site, id), [1n, 2n]);
  assert.equal(f.effects.broadcasts, sent + 1);
});

test("a replacement that the lost server signed and posted is shown, or hidden when its author withdraws", { timeout: 600_000 }, async t => {
  const site = await videoSite(t), { f, record } = site;
  const gone = await signed(site, "before its send"), kept = await signed(site, "before its fee");
  const restore = await site.copy();
  // Another post takes the nonce of both, so both are signed again for later ones.
  await otherPost(site);
  const posted = new Map<string, Operation>();
  for (const { id, transactionHash } of [gone, kept]) {
    await until(site, "the replacement", async () => (await record(id)).state === "ready");
    posted.set(id, await createOf(site, id));
    assert.notEqual((await record(id)).videoPost!.transactionHash, transactionHash);
  }
  await mine(site, "0x40");
  const sent = f.effects.broadcasts;
  await restore({ repeatSettle: true });

  const author = await f.login();
  await withdraw(author, gone.id);
  await site.restart();
  await until(site, "the removal of a replacement", () => erased(site, gone.id));
  await until(site, "the replacement that was kept", async () => (await record(kept.id)).state === "ready");
  for (const { id, create } of [gone, kept]) {
    const { transactionHash, unsentCreate, operation } = (await record(id)).videoPost!;
    const { operation_id, prepared_json } = posted.get(id)!;
    assert.equal(transactionHash, replayOf(posted.get(id)!).transactionHash);
    assert.deepEqual([operation!.operation_id, operation!.prepared_json], [operation_id, prepared_json]);
    assert.deepEqual(unsentCreate, create);
  }
  assert.deepEqual(await fee(site, gone.create), { status: "settled", actual: "0" });
  assert.equal(await fee(site, kept.create), null);
  assert.deepEqual(await revisions(site, gone.id), [1n, 2n]);
  assert.deepEqual(await revisions(site, kept.id), [1n]);
  await unseen(site, gone.id);
  assert.deepEqual(await site.visible(kept.id), { listed: true, playback: 200 });
  assert.equal((await statusOf(site, author, kept.id)).state, "ready");
  assert.equal(f.effects.broadcasts, sent + 1, "only the one removal was sent");
});

test("a replacement that reaches the chain after the return is still hidden", { timeout: 600_000 }, async t => {
  const site = await videoSite(t), { f, record, sweep } = site;
  const { id, transactionHash } = await signed(site, "before its send");
  const restore = await site.copy();
  await otherPost(site);
  f.chain.dropNextBroadcast();
  await site.process(id);
  const late = replayOf(await createOf(site, id));
  assert.notEqual(late.transactionHash, transactionHash);
  assert.deepEqual(await revisions(site, id), []);
  await mine(site, "0x40");
  const sent = f.effects.broadcasts;
  await restore();

  // A safe block is past the first nonce, and the post is not there.
  await withdraw(await f.login(), id);
  await sweep();
  await site.restart();
  await sweep();
  assert.equal(await erased(site, id), false);
  assert.equal(f.effects.broadcasts, sent);

  assert.equal((await include(site, late.signedTransaction)).status, "success");
  await until(site, "the removal of a late replacement", () => erased(site, id));
  assert.deepEqual(await revisions(site, id), [1n, 2n]);
  assert.equal(f.effects.broadcasts, sent + 1);
});

test("a removal that the lost server finished ends the video without another withdrawal", { timeout: 600_000 }, async t => {
  const site = await videoSite(t), { f, record } = site;
  // Both have the same nonce, so one is posted as copied and one as a replacement.
  const held = [await signed(site, "before its send"), await signed(site, "before its fee")];
  const restore = await site.copy();
  for (const { id } of held)
    await until(site, "the post", async () => (await record(id)).state === "ready");
  await mine(site, "0x40");
  const chain = await f.chain.rpc("evm_snapshot", []);
  const removals: TransactionSerializedLegacy[] = [];
  for (const { id } of held) {
    await withdraw(site.author, id);
    await until(site, "the removal on the lost server", () => erased(site, id));
    assert.deepEqual(await revisions(site, id), [1n, 2n]);
    removals.push(replayOf((await record(id)).videoPost!.hide as Operation).signedTransaction);
  }
  // The same removals again, in a block that is not safe when the site returns.
  assert.equal(await f.chain.rpc("evm_revert", [chain]), true);
  await mine(site, "0x800");
  const sent = f.effects.broadcasts;
  await restore({ repeatSettle: true });
  for (const raw of removals) assert.equal((await include(site, raw)).status, "success");
  await mine(site, "0x2");
  for (const { id } of held) {
    await site.process(id);
    await site.process(id);
    const waiting = await record(id);
    assert.equal(waiting.state, "publishing");
    assert.equal(waiting.videoPost!.transactionHash, undefined);
    await unseen(site, id);
  }

  await mine(site, "0x40");
  for (const { id } of held) {
    await until(site, "a video that was removed before the return", () => erased(site, id));
    assert.equal((await record(id)).videoPost!.hide, undefined);
    assert.deepEqual(await revisions(site, id), [1n, 2n]);
    await unseen(site, id);
  }
  assert.equal(f.effects.broadcasts, sent, "nothing was signed or sent for them");
});

test("a success that the network drops again is never written down", { timeout: 600_000 }, async t => {
  const site = await videoSite(t), { f, record, sweep } = site;
  const { id, saved, create, transactionHash } = await signed(site, "before its send");
  const restore = await site.copy();
  await mine(site, "0x40");
  const chain = await f.chain.rpc("evm_snapshot", []);
  await site.process(id);
  await mine(site, "0x2");
  assert.equal((await receiptOf(site, transactionHash)).status, "success");
  await restore();
  for (let run = 0; run < 2; run++) {
    await site.process(id);
    assert.equal((await record(id)).state, "publishing");
    assert.deepEqual((await record(id)).videoPost, saved.videoPost);
    assert.deepEqual(await fee(site, create), { status: "reserved", actual: null });
  }

  assert.equal(await f.chain.rpc("evm_revert", [chain]), true);
  await mine(site, "0x100");
  await sweep();
  const sent = f.effects.broadcasts;
  // The first look saw the nonce after the dropped one as open. The lost server
  // could have signed for that too, so one other post does not settle it.
  await otherPost(site);
  for (let run = 0; run < 2; run++) await sweep();
  assert.equal((await record(id)).state, "publishing");
  assert.deepEqual(await fee(site, create), { status: "reserved", actual: null });
  await otherPost(site);
  await until(site, "a post that was dropped", async () => (await record(id)).state === "failed");
  assert.deepEqual(await fee(site, create), { status: "settled", actual: "0" });
  assert.deepEqual(await revisions(site, id), []);
  assert.equal(f.effects.broadcasts, sent + 2, "only the other posts were sent");
});

test("a post that the contract refused keeps its real cost and can be withdrawn", { timeout: 600_000 }, async t => {
  const site = await videoSite(t), { f, record } = site;
  const { id, create, signedTransaction } = await signed(site, "before its send");
  const restore = await site.copy();
  await restore();
  const sent = f.effects.broadcasts, { postsContract } = site.clips.config;
  const code = await f.chain.rpc("eth_getCode", [postsContract, "latest"]);
  await f.chain.rpc("anvil_setCode", [postsContract, REFUSES]);
  const refused = await include(site, signedTransaction);
  await f.chain.rpc("anvil_setCode", [postsContract, code]);
  assert.equal(refused.status, "reverted");
  assert.equal(await f.chain.client.getTransactionCount({ address: refused.from }), parseTransaction(signedTransaction).nonce! + 1);
  await mine(site, "0x2");
  await site.process(id);
  assert.equal((await record(id)).state, "publishing", "the network can still replace the refusal");

  const cost = { status: "settled", actual: (refused.gasUsed * refused.effectiveGasPrice).toString() };
  await until(site, "a refused post", async () => (await record(id)).state === "failed");
  assert.equal((await record(id)).error, "media_public_consent_required");
  assert.equal((await createOf(site, id)).revertedHash, refused.transactionHash);
  assert.deepEqual(await fee(site, create), cost);
  await withdraw(await f.login(), id);
  await until(site, "its withdrawal", () => erased(site, id));
  assert.deepEqual(await fee(site, create), cost);
  assert.deepEqual(await revisions(site, id), []);
  assert.equal(f.effects.broadcasts, sent);
});
