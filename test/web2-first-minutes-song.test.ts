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
// - the network takes the registration in again but not the song's post: its
//   author goes on reading that it is published, it never comes back, or its
//   nonce stays taken and every later song and video is refused;
// - it is sent again as another transaction, or paid for twice;
// - the settings change before it is back, and it stays open for ever;
// - the recognition service still waits for the safe block, and the song ends
//   or is posted twice instead of being only slower;
// - the owner's last approval changes the settings while the song's catalogue
//   request is open, and it stays in processing for ever, or its author cannot post it again.
import assert from "node:assert/strict";
import test from "node:test";
import type { Hex } from "viem";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { loadJob, type PublicationJob } from "../packages/community/publication-store.ts";
import { postingOnInclusion, registrationSettled, reliedBlockReplaced, relyOn } from "../services/posting-reliance.ts";
import { clipHost, clipSong } from "./fixtures/published-clips.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { web2Other } from "./fixtures/web2-first-song-chain.ts";

type Fixture = Awaited<ReturnType<typeof web2FirstSongFixture>>;
const saved = async (db: D1Database, id: string) =>
  await loadJob(db, id) as PublicationJob & { attempts: number; error_code: string | null };
const newSite = async (t: { after(work: () => Promise<void>): void }, newest: Partial<Fixture["newest"]> = {}) => {
  const f = await web2FirstSongFixture({ http: true, localStorage: true, authorizationVersion: 2, nativeOriginal: true, song: clipSong, allowsDerivatives: true });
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
type Queued = Parameters<typeof communityQueue>[0];
const deliver = (f: Fixture, body: object) =>
  communityQueue({ messages: [{ body, ack() {}, retry() {} }] } as unknown as Queued, f.application.env);
/** The network replaces the registration's block, and keeps only the registration. */
async function replaceRegistration({ chain }: Fixture) {
  const old = chain.enrolled.receipt.blockHash;
  assert.equal(await chain.rpc("evm_revert", [chain.beforeRegistration]), true);
  await chain.rpc("evm_increaseTime", [1]);
  await chain.client.sendRawTransaction({ serializedTransaction: chain.original.rawTransaction });
  const receipt = await chain.client.waitForTransactionReceipt({ hash: chain.original.transactionHash });
  assert.notEqual(receipt.blockHash, old, "the registration is in another block");
  // Empty blocks bring the network fee back to what the lost post offered.
  await chain.rpc("anvil_mine", ["0x100", "0x0"]);
  await chain.holdSafe(receipt.blockNumber - 1n);
}
const postOf = async (f: Fixture, id: string) => (await f.application.db.prepare(
  `SELECT e.operation_id,e.status,e.prepared_json,r.status AS fee,r.amount,r.actual FROM external_operations e
   JOIN spending_reservations r ON r.reservation_id=e.operation_id||':fee' AND r.asset='post_fee_wei'
   WHERE e.job_id=? AND e.step='publication'`,
).bind(id).first<{ operation_id: string; status: string; prepared_json: string; fee: string; amount: string; actual: string | null }>())!;
const hashOf = (post: { prepared_json: string }) => JSON.parse(post.prepared_json).replay.transactionHash as Hex;
/** One tick and the blocks after it. Other jobs may report their own errors;
 * they are returned so that a failed test says why. */
const tick = async (f: Fixture) => {
  const errors = await communityScheduled(f.application.env).then(() => [], (error: unknown) =>
    (error instanceof AggregateError ? error.errors : [error]).map((each) => (each instanceof Error ? each.stack : String(each))?.slice(0, 600)));
  await f.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
  return errors.join("\n");
};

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

test("after a replaced registration block the lost song comes back by itself, and the next song and a video follow", { timeout: 300_000 }, async (t) => {
  const f = await newSite(t);
  const warned: string[] = [], said: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => { warned.push(String(line)); });
  t.mock.method(console, "error", (line: unknown) => { said.push(String(line)); });
  const replaced = () => said.filter((line) => line.includes("community_registration_replaced")).length;
  const { chain } = f, { env, db } = f.application, author = await f.login();
  const first = await f.publish(author), posted = await postOf(f, first.jobId);
  assert.equal(replaced(), 0);
  assert.equal((await view(f, author.cookie, first.jobId)).phase, "published");

  await replaceRegistration(f);
  await assert.rejects(chain.client.getTransactionReceipt({ hash: hashOf(posted) }), "the song's post is gone");
  // Its author reads it at once, before any work of the site.
  const { phase, errorCode, resumable } = await view(f, author.cookie, first.jobId);
  assert.deepEqual([phase, errorCode, resumable], ["publication", null, false]);

  // The tick tells the owner, also when nobody posts.
  await assert.rejects(communityScheduled(env), /community_registration_confirming/);
  assert.equal(replaced(), 1);
  const line = JSON.parse(said.find((text) => text.includes("community_registration_replaced"))!);
  assert.deepEqual([line.event, line.route, line.message], ["unnamed_error", "posting", "community_registration_replaced"]);

  const effects = { ...f.effects };
  let rounds = 0;
  const second = await f.publish(author, {
    async deliver(id, run) {
      if (!rounds++) {
        for (let n = 0; n < 3; n++) await run();
        const { attempts, error_code } = await saved(db, id);
        assert.deepEqual([attempts, error_code], [0, null], "the next song has not begun");
        assert.deepEqual(f.effects, effects, "and nothing is sent again before the registration is safe");
        assert.equal((await view(f, author.cookie, id)).errorCode, "community_registration_confirming", "its author reads why");
        chain.releaseSafe();
        const errors = await tick(f);
        assert.equal(f.effects.broadcasts - effects.broadcasts, 1, `sent once: ${errors} ${warned.join("\n")}`);
        assert.equal((await chain.client.getTransactionReceipt({ hash: hashOf(posted) })).status, "success", "the same bytes");
        await deliver(f, { jobId: first.jobId });
        await deliver(f, { jobId: first.jobId });
      }
      await run();
    },
  });
  assert.equal((await view(f, author.cookie, first.jobId)).phase, "published");
  assert.equal(second.job.phase, "published");
  assert.equal(f.effects.broadcasts - effects.broadcasts, 2, "each of the two once");
  const { posts } = await (await f.application.fetch("/api/feed")).json() as { posts: { audioUrl: string; transactionHash: Hex }[] };
  assert.deepEqual(posts.map((post) => post.transactionHash).sort(),
    [hashOf(posted), hashOf(await postOf(f, second.jobId))].sort(), "both songs are public");
  for (const { audioUrl } of posts) {
    const audio = await f.application.fetch(audioUrl);
    assert.equal(audio.status, 200);
    assert.deepEqual(new Uint8Array(await audio.arrayBuffer()), first.audio);
  }
  await tick(f);
  const back = await postOf(f, first.jobId), receipt = await chain.client.getTransactionReceipt({ hash: hashOf(posted) });
  assert.equal(back.prepared_json, posted.prepared_json, "nothing was signed again");
  assert.deepEqual([back.status, back.fee, back.actual],
    ["confirmed", "settled", (receipt.gasUsed * receipt.effectiveGasPrice).toString()], "one fee, from the receipt that counts");
  const total = await db.prepare(
    `SELECT b.reserved,b.spent,(SELECT sum(CAST(r.actual AS INTEGER)) FROM spending_reservations r
       WHERE r.scope=b.scope AND r.period=b.period AND r.asset=b.asset) AS paid
     FROM spending_budgets b WHERE b.asset='post_fee_wei' AND b.spent<>'0'`,
  ).first<{ reserved: string; spent: string; paid: number }>();
  assert.deepEqual([total?.reserved, total?.spent], ["0", String(total?.paid)], "the owner's limit counts it once");
  assert.equal(warned.filter((text) => text.includes("publication_bytes_resent")).length, 1);

  const { unposted } = await clipHost(f), video = await unposted();
  const state = async () => (await db.prepare("SELECT state,body FROM community_media WHERE id=?")
    .bind(video).first<{ state: string; body: string }>())!;
  for (let n = 0; n < 10 && (await state()).state !== "ready"; n++) {
    await deliver(f, { kind: "community-media/1", communityId: f.application.configuration().communityId, mediaId: video });
    await chain.mine({ method: "anvil_mine", params: ["0x2", "0x0"] });
  }
  const shown = await state();
  assert.equal(shown.state, "ready", shown.body);
  const feed = await f.application.fetch("/api/media/feed");
  assert.deepEqual((await feed.json() as { items: { id: string }[] }).items.map(({ id }) => id), [video]);
});

test("a lost video comes back too, and a lost song of earlier settings ends with a reason", { timeout: 300_000 }, async (t) => {
  const f = await newSite(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const { chain } = f, { db } = f.application, author = await f.login();
  chain.releaseSafe();
  await f.publish(author);
  const { unposted, installPolicy } = await clipHost(f), video = await unposted();
  const state = async () => (await db.prepare("SELECT state FROM community_media WHERE id=?").bind(video).first<string>("state"))!;
  const post = async () => {
    for (let n = 0; n < 10 && (await state()) !== "ready"; n++) {
      await deliver(f, { kind: "community-media/1", communityId: f.application.configuration().communityId, mediaId: video });
      await chain.mine({ method: "anvil_mine", params: ["0x2", "0x0"] });
    }
    assert.equal(await state(), "ready", (await db.prepare("SELECT body FROM community_media WHERE id=?").bind(video).first<string>("body"))!);
  };
  const status = async () => {
    const answer = await f.application.fetch(`/api/media/${video}`, { headers: { cookie: author.cookie } });
    assert.equal(answer.status, 200, await answer.clone().text());
    return (await answer.json() as { state: string }).state;
  };
  // A block above the safe one is replaced: only the video is lost.
  let before = await chain.rpc("evm_snapshot");
  await chain.holdSafe();
  await post();
  assert.equal(await status(), "ready");
  assert.equal(await chain.rpc("evm_revert", [before]), true);
  await chain.rpc("anvil_mine", ["0x100", "0x0"]);
  assert.equal(await status(), "processing", "its author does not read that it is posted");
  let sent = f.effects.broadcasts;
  const errors = await tick(f);
  assert.equal(f.effects.broadcasts - sent, 1, `sent by the tick: ${errors}`);
  await post();
  assert.equal(f.effects.broadcasts - sent, 1, "the same post, once");
  assert.equal(await status(), "ready");

  // The same for a song, but the settings change before it is back.
  before = await chain.rpc("evm_snapshot");
  await chain.holdSafe();
  const lost = await f.publish(author);
  assert.equal(await chain.rpc("evm_revert", [before]), true);
  await chain.rpc("anvil_mine", ["0x100", "0x0"]);
  await chain.nextRevision();
  installPolicy(f.application.configuration().configurationRevision);
  chain.releaseSafe();
  sent = f.effects.broadcasts;
  for (let n = 0; n < 4 && (await saved(db, lost.jobId)).phase !== "failed"; n++) await tick(f);
  const { phase, errorCode, resumable } = await view(f, author.cookie, lost.jobId);
  assert.deepEqual([phase, errorCode, resumable], ["failed", "publication_configuration_outdated", false]);
  assert.equal(f.effects.broadcasts - sent, 1, "the contract refuses it, which frees its nonce");
  const again = await f.publish(author);
  assert.equal(again.job.phase, "published", "its author can post it again");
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
  relyOn(id, { blockNumber: block.number, blockHash: block.hash }, 2);
  assert.equal(await reliedBlockReplaced(client, id), false);
  await rpc("evm_revert", [snapshot]);
  await rpc("evm_increaseTime", [7]);
  await rpc("evm_mine");
  const next = await client.getBlock();
  assert.equal(next.number, block.number);
  assert.equal(await reliedBlockReplaced(client, id), true);
  // A later look at the new block does not make it trusted.
  relyOn(id, { blockNumber: next.number, blockHash: next.hash }, 2);
  assert.equal(await reliedBlockReplaced(client, id), true);
  registrationSettled(id, 1);
  assert.equal(await reliedBlockReplaced(client, id), true, "a safe block has only the registration");
  registrationSettled(id, 2);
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
        await run();
        const begun = await db.prepare("SELECT status FROM external_operations WHERE job_id=? AND step='catalog_reserve'")
          .bind(id).first<string>("status");
        assert.ok(begun && ["running", "uncertain"].includes(begun), `its catalogue request is open: ${begun}`);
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
  assert.equal(f.effects.broadcasts, before.broadcasts, "nothing was sent for it");
  // The sweep cancels its request and removes the files it had stored early.
  for (let n = 0; n < 3; n++) await tick(f);
  const open = await db.prepare("SELECT COUNT(*) AS n FROM external_operations WHERE job_id=? AND status NOT IN ('confirmed','failed')")
    .bind(early).first<number>("n");
  assert.equal(open, 0, "nothing of it stays open");

  const again = await f.publish(author);
  assert.equal(again.job.phase, "published");
  assert.notEqual(again.jobId, early);
  assert.equal(f.effects.broadcasts - before.broadcasts, 1, "only the second one is on the chain");
  await f.assertPublicSong(again);
});
