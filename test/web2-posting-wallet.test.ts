// The wallet that pays for posts, from the site's real tables. Ways to fail,
// written before the code:
// 1. A failed or slow read shows as 0, or keeps showing an old balance.
// 2. The chain or the tables are read more than once a minute.
// 3. A slow network holds up the setup page.
// 4. A song of another community, or a finished one, is counted.
// 5. Tables that cannot be read count as no songs.
// 6. "Add funds" stays after a refill.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { Address, Hex } from "viem";
import { createPostingWallet } from "../apps/community-wizard/server/web2-posting-wallet.ts";
import { songsWaitingForFunds } from "../deploy/linux/web2-waiting-songs.ts";
import { dirname } from "node:path";
import { createInstalledHostFixture, LOW_BALANCE_CODE, SAMPLE_COMMUNITY_ID } from "./fixtures/web2-installed-host.ts";

const publisher = "0x00000000000000000000000000000000000000ee" as Address;
const community = SAMPLE_COMMUNITY_ID as Hex;
const POST_WEI = 396_000n * 1_000_000n;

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
    song("other-reason", community, "publication", "publication_fee_exceeds_cap");
    song("posted", community, "published");
    song("ended", community, "failed");

    let at = 1_000_000, wei = 25_000n * POST_WEI, chainReads = 0, tableReads = 0;
    let answer: () => Promise<bigint> = async () => wei;
    const wallet = createPostingWallet({
      chain: { getBalance: () => { chainReads++; return answer(); }, getGasPrice: async () => 1_000_000n },
      chainId: 6343,
      waitingSongs: (id) => { tableReads++; return songsWaitingForFunds(dirname(fx.d1Path), id); },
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
    wei = POST_WEI - 1n;
    assert.equal((await look()).balance?.posts, 0);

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
    answer = async () => 1_000n * POST_WEI;
    assert.deepEqual((await look()).balance, { posts: 1_000, low: false });
  } finally {
    await fx.cleanup();
  }
});
