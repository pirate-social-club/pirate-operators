// The wallet that pays for posts, from the site's real tables. Ways to fail,
// written before the code:
// 1. A failed or slow read shows as 0, or keeps showing an old balance.
// 2. The chain or the tables are read more than once a minute.
// 3. A slow network holds up the setup page.
// 4. A song of another community, or a finished one, is counted.
// 5. Tables that cannot be read count as no songs.
// 6. "Add funds" stays after a refill.
// 7. Tables that take long hide a balance that is known to be low.
// 8. The price is above the site's own limit, and the row still says enough.
// 9. It then says that songs wait when none does, or misses one that does.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Address, Hex } from "viem";
import { createPostingWallet } from "../apps/community-wizard/server/web2-posting-wallet.ts";
import { songsWaitingToPost } from "../deploy/linux/web2-waiting-songs.ts";
import { dirname } from "node:path";
import { createInstalledHostFixture, LOW_BALANCE_CODE, SAMPLE_COMMUNITY_ID } from "./fixtures/web2-installed-host.ts";

const publisher = "0x00000000000000000000000000000000000000ee" as Address;
const community = SAMPLE_COMMUNITY_ID as Hex;
// What a post costs, and what the site wants to see before it sends one.
const USES = 378_000n * 1_000_000n, NEEDS = 463_668n * 1_000_000n;
const enoughFor = (posts: number) => NEEDS + BigInt(posts - 1) * USES;

test("the posting wallet tells the owner when songs wait for funds, and never guesses", async () => {
  const fx = await createInstalledHostFixture();
  try {
    const change = (run: (db: DatabaseSync) => void) => {
      const db = new DatabaseSync(fx.d1Path);
      try { run(db); } finally { db.close(); }
    };
    const song = (id: string, communityId: string, phase = "publication", code: string = LOW_BALANCE_CODE) =>
      change((db) => db.prepare(
        `INSERT INTO publication_jobs(job_id, submission_id, input_hash, authority_json, phase, due_at, error_code, created_at, updated_at)
         VALUES(?,?,?,?,?,1,?,1,1)`,
      ).run(id, "sub-" + id, "0x" + "12".repeat(32), JSON.stringify({ communityId }), phase, code));
    song("a", community);
    song("b", community.toUpperCase().replace("0X", "0x"));
    song("other-community", "0x" + "ef".repeat(32));
    song("too-dear", community, "publication", "publication_fee_exceeds_cap");
    song("too-dear-elsewhere", "0x" + "ef".repeat(32), "publication", "publication_fee_exceeds_cap");
    song("too-dear-posted", community, "published", "publication_fee_exceeds_cap");
    song("other-reason", community, "publication", "media_publication_pending");
    song("posted", community, "published");
    song("ended", community, "failed");
    // The same wallet pays for videos, which a site may not have at all.
    assert.deepEqual(await songsWaitingToPost(dirname(fx.d1Path), community), { funds: 2, fees: 1 });
    change((db) => {
      db.exec("CREATE TABLE IF NOT EXISTS community_media(id TEXT PRIMARY KEY, community_id TEXT, state TEXT, body TEXT)");
      const video = db.prepare("INSERT INTO community_media(id,community_id,state,body) VALUES(?,?,?,?)");
      for (const [id, whose, state, error] of [
        ["v-funds", community, "publishing", LOW_BALANCE_CODE],
        ["v-fees", community, "publishing", "publication_fee_exceeds_cap"],
        ["v-storage", community, "publishing", "media_waiting_for_storage"],
        ["v-posted", community, "ready", LOW_BALANCE_CODE],
        ["v-elsewhere", "0x" + "ef".repeat(32), "publishing", LOW_BALANCE_CODE],
      ] as const) video.run(id, whose, state, JSON.stringify({ error }));
    });
    assert.deepEqual(await songsWaitingToPost(dirname(fx.d1Path), community), { funds: 3, fees: 2 });
    change((db) => db.exec("DELETE FROM community_media"));

    let at = 1_000_000, wei = enoughFor(25_000), chainReads = 0, tableReads = 0;
    let answer: () => Promise<bigint> = async () => wei;
    let price = 1_000_000n, slow: Promise<void> | undefined;
    const wallet = createPostingWallet({
      chain: { getBalance: () => { chainReads++; return answer(); }, getGasPrice: async () => price },
      chainId: 6343,
      waitingSongs: async (id) => { tableReads++; await slow; return songsWaitingToPost(dirname(fx.d1Path), id); },
      now: () => at,
      limitMs: 200,
    });
    const look = async () => {
      await wallet.refresh(publisher, community);
      return wallet.snapshot()!;
    };
    const nextMinute = () => { at += 60_000; };

    // Enough: the tables are not read at all. Two tabs share one read.
    const [first] = await Promise.all([look(), look()]);
    assert.deepEqual(first, { address: publisher, network: "MegaETH testnet", balance: { posts: 25_000, low: false } });
    assert.equal(chainReads, 1);
    assert.equal(tableReads, 0);

    // Within the minute the same answer stands.
    wei = 0n;
    at += 59_999;
    assert.equal((await look()).balance?.low, false);
    assert.equal(chainReads, 1);

    at += 1;
    assert.deepEqual((await look()).balance, { posts: 0, low: true, waitingSongs: 2 });

    // One wei below a post is no post.
    nextMinute();
    wei = NEEDS - 1n;
    assert.equal((await look()).balance?.posts, 0);
    nextMinute();
    wei = NEEDS;
    assert.equal((await look()).balance?.posts, 1);

    // Low ends at a hundred posts.
    nextMinute();
    wei = enoughFor(100) - 1n;
    assert.deepEqual((await look()).balance, { posts: 99, low: true, waitingSongs: 2 });
    nextMinute();
    wei = enoughFor(100);
    assert.deepEqual((await look()).balance, { posts: 100, low: false });

    // Slow tables: low shows at once, the number of songs when it is known.
    nextMinute();
    wei = 0n;
    let finish!: () => void;
    slow = new Promise((resolve) => { finish = resolve; });
    assert.deepEqual((await look()).balance, { posts: 0, low: true });
    finish();
    while (wallet.snapshot()!.balance?.waitingSongs === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(wallet.snapshot()!.balance, { posts: 0, low: true, waitingSongs: 2 });
    slow = undefined;

    // At the site's limit posts still go out. One wei above it none does.
    nextMinute();
    wei = 10n ** 18n;
    price = 30_000_000n;
    assert.equal((await look()).feesTooHigh, undefined);
    nextMinute();
    price += 1n;
    const dear = await look();
    assert.equal(dear.feesTooHigh, true);
    // The song that met the high price, and the two that found the wallet empty.
    assert.equal(dear.balance?.low, false);
    assert.equal(dear.balance?.waitingSongs, 3);
    nextMinute();
    change((db) => db.exec("UPDATE publication_jobs SET phase='published' WHERE phase='publication'"));
    assert.equal((await look()).balance?.waitingSongs, 0);
    price = 1_000_000n;

    // A failed read says so, and is not repeated within the minute either.
    nextMinute();
    answer = async () => { throw new Error("offline"); };
    assert.equal("balance" in (await look()), false);
    const reads = chainReads;
    await look();
    assert.equal(chainReads, reads);

    // A network that never answers holds the page no longer than the limit.
    nextMinute();
    answer = () => new Promise(() => {});
    const began = performance.now();
    assert.equal("balance" in (await look()), false);
    assert(performance.now() - began < 2_000);

    // Tables that cannot be read are unknown, not zero.
    nextMinute();
    answer = async () => 0n;
    change((db) => db.exec("ALTER TABLE publication_jobs RENAME TO away"));
    assert.deepEqual((await look()).balance, { posts: 0, low: true });
    change((db) => db.exec("ALTER TABLE away RENAME TO publication_jobs"));

    // After a refill nothing asks for funds, although the songs still wait.
    nextMinute();
    answer = async () => enoughFor(1_000);
    assert.deepEqual((await look()).balance, { posts: 1_000, low: false });
  } finally {
    await fx.cleanup();
  }
});
