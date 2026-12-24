// A song posted right after setup, while the registration is in a block that
// is not safe yet.
//
// Ways this can fail:
// - the song waits for the safe block, about five minutes;
// - work that is not a post goes on before the block is safe;
// - an authority that was withdrawn just before is not noticed, because only a
//   newer block than the safe one has it, and something is stored or sent;
// - the chain replaces the registration's block after a song went out, the
//   owner is not told, and the site goes on posting;
// - the recognition service still waits for the safe block, and the song ends
//   or is posted twice instead of being only slower;
// - the owner's last approval changes the settings before the song has started,
//   and it stays in processing for ever, or its author cannot post it again.
import assert from "node:assert/strict";
import test from "node:test";
import type { Hex } from "viem";
import { communityScheduled } from "../services/community-application.ts";
import { loadJob, type PublicationJob } from "../packages/community/publication-store.ts";
import { postingOnInclusion, registrationSettled, reliedBlockReplaced, relyOn } from "../services/posting-reliance.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { web2Other } from "./fixtures/web2-first-song-chain.ts";

type Fixture = Awaited<ReturnType<typeof web2FirstSongFixture>>;
const saved = async (db: D1Database, id: string) =>
  await loadJob(db, id) as PublicationJob & { attempts: number; error_code: string | null };
const newSite = async (t: { after(work: () => Promise<void>): void }, newest: Partial<Fixture["newest"]> = {}) => {
  const f = await web2FirstSongFixture({ http: true, localStorage: true, authorizationVersion: 2, nativeOriginal: true });
  t.after(f.close);
  // Every test is a new process with the same community.
  registrationSettled(f.chain.profile.communityId);
  Object.assign(f.newest, { service: true, pinner: true, ...newest });
  await f.chain.holdSafe(BigInt(f.chain.enrolled.receipt.blockNumber) - 1n);
  return f;
};
const view = async (f: Fixture, cookie: string, id: string) => {
  const response = await f.application.fetch(`/api/jobs/${id}`, { headers: { cookie } });
  assert.equal(response.status, 200, await response.clone().text());
  return await response.json() as { phase: string; errorCode: string | null; resumable: boolean };
};
const stopped = new Error("the test has seen enough");

test("a song posted before the registration is safe is public without waiting for it", { timeout: 240_000 }, async (t) => {
  const f = await newSite(t);
  t.mock.method(console, "warn", () => {});
  const author = await f.login(), before = { ...f.effects };
  assert.equal(author.session.publisher, true, "the owner may post at once");
  const song = await f.publish(author, {
    async deliver(id, run) {
      await run();
      assert.notEqual((await view(f, author.cookie, id)).errorCode, "community_registration_confirming");
    },
  });
  assert.equal(song.job.phase, "published");
  await f.assertPublicSong(song);
  assert.equal(f.effects.broadcasts - before.broadcasts, 1, "posted once");
  assert.equal(f.effects.catalogUploads - before.catalogUploads, 1);
  // Safe is still behind, and everything that is not a post still waits for it.
  await assert.rejects(communityScheduled(f.application.env), /community_registration_confirming/);
  f.chain.releaseSafe();
  await f.assertPublicSong(song);
});

test("with a recognition service that waits for the safe block the song is only slower", { timeout: 240_000 }, async (t) => {
  const f = await newSite(t, { service: false });
  t.mock.method(console, "warn", () => {});
  const { db } = f.application, author = await f.login(), before = { ...f.effects };
  let rounds = 0;
  const song = await f.publish(author, {
    async deliver(id, run) {
      // More looks than a queue makes for one message.
      if (++rounds === 8) {
        const waiting = await saved(db, id);
        assert.ok(!["failed", "held", "blocked", "published"].includes(waiting.phase), waiting.phase);
        assert.equal(f.effects.broadcasts, before.broadcasts, "nothing was posted without the catalogue");
        assert.equal(f.effects.catalogUploads, before.catalogUploads);
        f.chain.releaseSafe();
      }
      await run();
    },
  });
  assert.ok(rounds >= 8, "it waited for the service");
  assert.equal(song.job.phase, "published");
  assert.equal(f.effects.broadcasts - before.broadcasts, 1, "posted once");
  assert.equal(f.effects.catalogUploads - before.catalogUploads, 1);
  await f.assertPublicSong(song);
});

for (const [when, from] of [["before the song has started", "catalog_reserve"], ["just before it is sent", "publication"]] as const)
  test(`an authority withdrawn in the newest block ${when} stops the song`, { timeout: 240_000 }, async (t) => {
    const f = await newSite(t);
    t.mock.method(console, "warn", () => {});
    const { db } = f.application, author = await f.login();
    let effects: typeof f.effects | undefined;
    await assert.rejects(f.publish(author, {
      async deliver(id, run) {
        const { phase } = await saved(db, id);
        if (phase !== from) return run();
        await f.chain.nextRevision({ publisher: web2Other.address.toLowerCase() as Hex });
        effects = { ...f.effects };
        for (let n = 0; n < 4; n++) await run();
        assert.notEqual((await saved(db, id)).phase, "published");
        assert.deepEqual(f.effects, effects, "nothing more was stored, uploaded or sent");
        const feed = await f.application.fetch("/api/feed");
        if (feed.ok) assert.deepEqual((await feed.json() as { posts: unknown[] }).posts, []);
        throw stopped;
      },
    }), stopped);
    assert.ok(effects, `the song reached ${from}`);
  });

test("after a replaced registration block the site says so and posts only once safe has it", { timeout: 240_000 }, async (t) => {
  const f = await newSite(t);
  t.mock.method(console, "warn", () => {});
  const said: string[] = [];
  t.mock.method(console, "error", (line: unknown) => { said.push(String(line)); });
  const replaced = () => said.filter((line) => line.includes("community_registration_replaced")).length;
  const { chain } = f, { env, db } = f.application, author = await f.login();
  await f.publish(author);
  assert.equal(replaced(), 0);

  const old = chain.enrolled.receipt.blockHash;
  assert.equal(await chain.rpc("evm_revert", [chain.beforeRegistration]), true);
  await chain.rpc("evm_increaseTime", [1]);
  await chain.client.sendRawTransaction({ serializedTransaction: chain.original.rawTransaction });
  const receipt = await chain.client.waitForTransactionReceipt({ hash: chain.original.transactionHash });
  assert.notEqual(receipt.blockHash, old, "the registration is in another block");
  await chain.rpc("anvil_mine", ["0x40", "0x0"]);
  await chain.holdSafe(receipt.blockNumber - 1n);

  // The tick tells the owner, also when nobody posts.
  await assert.rejects(communityScheduled(env), /community_registration_confirming/);
  assert.equal(replaced(), 1);
  const line = JSON.parse(said.find((text) => text.includes("community_registration_replaced"))!);
  assert.deepEqual([line.event, line.route, line.message], ["unnamed_error", "posting", "community_registration_replaced"]);

  const effects = { ...f.effects };
  await assert.rejects(f.publish(author, {
    async deliver(id, run) {
      for (let n = 0; n < 3; n++) await run();
      const { attempts, error_code } = await saved(db, id);
      assert.deepEqual([attempts, error_code], [0, null], "the next song has not begun");
      assert.deepEqual(f.effects, effects);
      assert.equal((await view(f, author.cookie, id)).errorCode, "community_registration_confirming", "its author reads why");
      chain.releaseSafe();
      await run();
      assert.ok((await saved(db, id)).attempts > 0, "it goes on once a safe block has the registration");
      throw stopped;
    },
  }), stopped);
});

test("a block that a post stood on is watched until a safe block has the community", { timeout: 120_000 }, async (t) => {
  // The signed plan names the registration's block, but not that of a first
  // activation. Only this memory can notice that one's replacement.
  const f = await newSite(t), { client, rpc } = f.chain, id = `0x${"5".repeat(64)}`;
  t.after(async () => registrationSettled(id));
  t.mock.method(console, "error", () => {});
  const snapshot = await rpc("evm_snapshot");
  await rpc("evm_mine");
  const block = await client.getBlock();
  relyOn(id, { blockNumber: block.number, blockHash: block.hash });
  assert.equal(await reliedBlockReplaced(client, id), false);
  await rpc("evm_revert", [snapshot]);
  await rpc("evm_increaseTime", [7]);
  await rpc("evm_mine");
  const next = await client.getBlock();
  assert.equal(next.number, block.number);
  assert.equal(await reliedBlockReplaced(client, id), true);
  // A later look at the new block does not make it trusted.
  relyOn(id, { blockNumber: next.number, blockHash: next.hash });
  assert.equal(await reliedBlockReplaced(client, id), true);
  registrationSettled(id);
  assert.equal(await reliedBlockReplaced(client, id), false);
  assert.equal(postingOnInclusion(id), false);
});

test("a song posted before the owner's last approval ends with a reason and can be posted again", { timeout: 240_000 }, async (t) => {
  const f = await newSite(t);
  t.mock.method(console, "warn", () => {});
  const { db } = f.application, { chain } = f;
  const author = await f.login(), before = { ...f.effects };

  let early = "", rounds = 0;
  await assert.rejects(f.publish(author, {
    async deliver(id, run) {
      if (!early) {
        early = id;
        // The approval changes the configuration before the first delivery.
        await chain.nextRevision();
        chain.releaseSafe();
      }
      rounds++;
      await run();
    },
  }), "it is not published");
  assert.equal(rounds, 1, "it ends at the first look");
  // The page tells the author why, and offers Start again, for this very code.
  const { phase, errorCode, resumable } = await view(f, author.cookie, early);
  assert.deepEqual([phase, errorCode, resumable], ["failed", "publication_configuration_outdated", false]);
  assert.deepEqual(f.effects, before, "nothing was sent, uploaded or pinned for it");
  const open = await db.prepare("SELECT COUNT(*) AS n FROM external_operations WHERE job_id=? AND status NOT IN ('confirmed','failed')")
    .bind(early).first<number>("n");
  assert.equal(open, 0, "nothing of it stays open");

  const again = await f.publish(author);
  assert.equal(again.job.phase, "published");
  assert.notEqual(again.jobId, early);
  assert.equal(f.effects.broadcasts - before.broadcasts, 1, "only the second one is on the chain");
  await f.assertPublicSong(again);
});
