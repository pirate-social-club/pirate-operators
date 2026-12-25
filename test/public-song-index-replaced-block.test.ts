// The chain replaces the block at which the song index has saved its place. The
// real /api/feed over a local chain that really replaces its newest blocks.
// Guarded here: a feed that stays refused until somebody repairs it by hand, a
// song that outlives its block, a song published again that is not shown, a
// withdrawn song that comes back, a kept list that ends during the repair, and a
// repair that reads everything since the last song again. Also a block replaced
// between two reads of one check, whose song would be missing for good.
import assert from "node:assert/strict";
import test from "node:test";
import { keccak256, type Hex } from "viem";
import { createPublicResults } from "../services/public-song-feed.ts";
import { web2Owner } from "./fixtures/web2-first-song-chain.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

test("the feed recovers by itself when the chain replaces the index's saved block", { timeout: 300_000 }, async (t) => {
  // The last part mines more blocks than Anvil keeps the state of by itself.
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, historyLimit: 20_000 });
  t.after(f.close);
  const { env, db } = f.application,
    { communityId, postsContract } = f.application.configuration(),
    { rpc } = f.chain,
    owner = await f.login();

  const feed = async () => {
    const response = await f.application.fetch("/api/feed"),
      body = (await response.json()) as { error?: string; posts?: { manifest: { postId: string } }[] };
    return [response.status, body.error ?? body.posts!.map((post) => post.manifest.postId)];
  };
  const hashAt = async (block: number) =>
    ((await rpc("eth_getBlockByNumber", ["0x" + block.toString(16), false])) as { hash: Hex }).hash;
  const place = async (key: string = postsContract) =>
    (await db.prepare("SELECT next_block,checkpoint_hash FROM chain_scan_state WHERE contract_address=?").bind(key)
      .first<{ next_block: string; checkpoint_hash: string }>())!;
  const row = async (postId: string) =>
    (await db.prepare("SELECT block_number,block_hash,transaction_hash FROM public_post_revisions WHERE post_id=?").bind(postId)
      .first<{ block_number: string; block_hash: string; transaction_hash: Hex }>());
  /** Replaces every block from this one on with a block without transactions. */
  const replaceFrom = async (block: number) => {
    const saved = await place(),
      head = Number(await rpc("eth_blockNumber"));
    await rpc("anvil_reorg", [head - block + 1, []]);
    assert.notEqual(await hashAt(Number(saved.next_block) - 1), saved.checkpoint_hash, "the saved block was replaced");
  };
  const publish = async () => {
    const { submissionId } = await f.publish(owner);
    return (await db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?").bind(submissionId)
      .first<{ post_id: string }>())!.post_id;
  };
  const withdraw = (postId: string) =>
    db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)")
      .bind(`publicSong:${communityId}:${postId}`, JSON.stringify({ withdrawnAt: Date.now() })).run();

  const older = await publish(),
    newer = await publish();
  assert.deepEqual(await feed(), [200, [newer, older]]);
  await withdraw(older);
  assert.deepEqual(await feed(), [200, [newer]]);
  const { transaction_hash } = (await row(newer))!,
    signed = f.chain.broadcastTransactions.find((raw) => keccak256(raw) === transaction_hash)!;
  /** The song's own transaction again, in the next block. */
  const publishAgain = async () => {
    await rpc("eth_sendRawTransaction", [signed]);
    await f.chain.client.waitForTransactionReceipt({ hash: transaction_hash });
    await rpc("evm_mine");
  };

  await t.test("its song goes with the block, in the very next feed", async (t) => {
    const warn = t.mock.method(console, "warn");
    await replaceFrom(Number((await row(newer))!.block_number));
    assert.deepEqual(await feed(), [200, []]);
    assert.equal(await row(newer), null);
    assert.ok(await row(older), "what is below stays indexed");
    const moves = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("public_song_index_moved_back"));
    assert.equal(moves.length, 1, "the operator can see that the index went back");
    assert.equal((JSON.parse(moves[0]!) as { toBlock: string }).toBlock, (await row(older))!.block_number);
  });

  await t.test("the song is back once another block has it", async () => {
    await publishAgain();
    assert.deepEqual(await feed(), [200, [newer]]);
    const { block_number, block_hash } = (await row(newer))!;
    assert.equal(block_hash, await hashAt(Number(block_number)));
  });

  await t.test("a kept list is shown until the recovered one is there", async () => {
    let now = Date.now(),
      refreshes: Promise<unknown>[] = [];
    env.PUBLIC_RESULTS = createPublicResults(() => now);
    env.LIVE_WAIT_UNTIL = (work) => { refreshes.push(work); };
    const refreshed = async () => {
      await Promise.all(refreshes);
      refreshes = [];
    };
    assert.deepEqual(await feed(), [200, [newer]]);
    await refreshed();
    await replaceFrom(Number((await row(newer))!.block_number));
    now += 20_000;
    assert.deepEqual(await feed(), [200, [newer]]);
    await refreshed();
    assert.deepEqual(await feed(), [200, []]);
    await refreshed();
    env.PUBLIC_RESULTS = undefined;
    env.LIVE_WAIT_UNTIL = undefined;
  });

  await t.test("a block replaced just after its check brings its song too", async () => {
    const saved = Number((await place()).next_block) - 1;
    assert.equal(await hashAt(saved), (await place()).checkpoint_hash);
    await rpc("evm_mine");
    let replaced = false;
    f.chain.afterNextRead(BigInt(saved), async () => {
      const head = Number(await rpc("eth_blockNumber"));
      await rpc("anvil_reorg", [head - saved + 1, [[signed, 0]]]);
      replaced = true;
    });
    assert.deepEqual(await feed(), [200, [newer]]);
    assert.ok(replaced);
    assert.equal(Number((await row(newer))!.block_number), saved, "it is in the replaced block, not after it");
    await replaceFrom(saved);
    assert.deepEqual(await feed(), [200, []]);
  });

  await t.test("so does one replaced between the search for songs and the read of its hash", async () => {
    await rpc("evm_mine");
    const saved = Number((await place()).next_block) - 1,
      last = Number(await rpc("eth_blockNumber")) - 1;
    assert.equal(last, saved + 1);
    let replaced = false;
    f.chain.afterNextSearch(BigInt(last), BigInt(last), async () => {
      await rpc("anvil_reorg", [2, [[signed, 0]]]);
      replaced = true;
    });
    assert.deepEqual(await feed(), [200, [newer]]);
    assert.ok(replaced);
    assert.equal(Number((await row(newer))!.block_number), last, "it is in the replaced block, not after it");
    await replaceFrom(last);
    assert.deepEqual(await feed(), [200, []]);
  });

  await t.test("a withdrawn song does not come back with its new block", async () => {
    await publishAgain();
    assert.deepEqual(await feed(), [200, [newer]]);
    await withdraw(newer);
    await replaceFrom(Number((await row(newer))!.block_number));
    assert.deepEqual(await feed(), [200, []]);
    await publishAgain();
    assert.deepEqual(await feed(), [200, []]);
    assert.ok(await row(newer), "it is indexed, and withdrawn");
  });

  await t.test("long after the last song only the newest blocks are read again", async () => {
    await rpc("anvil_mine", ["0x2ee0", "0x0"]);
    assert.deepEqual(await feed(), [200, []]);
    await rpc("evm_mine");
    assert.deepEqual(await feed(), [200, []]);
    const earlier = await place(`${postsContract}:earlier`);
    assert.ok(Number(earlier.next_block) > 10_000);
    const head = Number(await rpc("eth_blockNumber")),
      searches = f.chain.logSearches.length;
    // An empty block can come back as it was. One with a transaction cannot.
    const other = await web2Owner.signTransaction({
      type: "legacy", chainId: 6343, to: web2Owner.address, value: 0n, gas: 21_000n, gasPrice: 1_000_000_000n,
      nonce: Number(await rpc("eth_getTransactionCount", [web2Owner.address, "latest"])),
    });
    await rpc("anvil_reorg", [5, [[other, 0]]]);
    assert.notEqual(await hashAt(head - 1), (await place()).checkpoint_hash);
    assert.deepEqual(await feed(), [200, []]);
    assert.ok(f.chain.logSearches.slice(searches).includes(BigInt(earlier.next_block)));
    assert.equal((await place()).checkpoint_hash, await hashAt(head - 1));
  });
});

test("a hidden song can move to an earlier page of the same scan", { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, historyLimit: 20_000 });
  t.after(f.close);
  const { db } = f.application, { communityId } = f.application.configuration(), { rpc } = f.chain, owner = await f.login();
  const feed = async () => {
    const response = await f.application.fetch("/api/feed"),
      body = (await response.json()) as { error?: string; posts?: { manifest: { postId: string } }[] };
    return [response.status, body.error ?? body.posts!.map((post) => post.manifest.postId)];
  };
  const row = (postId: string) =>
    db.prepare("SELECT community_id,block_number,transaction_hash,manifest_uri FROM public_post_revisions WHERE post_id=?")
      .bind(postId).first<{ community_id: string; block_number: string; transaction_hash: Hex; manifest_uri: string }>();
  const { submissionId } = await f.publish(owner),
    postId = (await db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?").bind(submissionId)
      .first<{ post_id: string }>())!.post_id;
  assert.deepEqual(await feed(), [200, [postId]]);
  const { block_number, transaction_hash, manifest_uri } = (await row(postId))!,
    signed = f.chain.broadcastTransactions.find((raw) => keccak256(raw) === transaction_hash)!;
  const publishAgain = async () => {
    await rpc("eth_sendRawTransaction", [signed]);
    await f.chain.client.waitForTransactionReceipt({ hash: transaction_hash });
    await rpc("evm_mine");
  };
  await rpc("anvil_reorg", [Number(await rpc("eth_blockNumber")) - Number(block_number) + 1, []]);
  assert.deepEqual(await feed(), [200, []]);
  f.chain.contents.delete(manifest_uri.slice(7));
  const snapshot = await rpc("evm_snapshot");
  await rpc("anvil_mine", ["0x271a", "0x0"]);
  await publishAgain();
  assert.deepEqual(await feed(), [200, []]);
  const original = Number((await row(postId))!.block_number);
  await rpc("evm_revert", [snapshot]);
  await publishAgain();
  await rpc("anvil_mine", ["0x271a", "0x0"]);
  assert.deepEqual(await feed(), [200, []]);
  const moved = (await row(postId))!;
  assert.equal(Number(moved.block_number), original - 10_010);
  assert.equal(moved.community_id, `unresolved:${communityId}`);
});
