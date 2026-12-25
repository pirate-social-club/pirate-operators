// A site that returned from a copy, with songs on the chain that the copy does not
// know, or not as posted. Their manifests may be gone with the old bucket.
//
// Ways this can fail:
// - the feed stops for good at a post whose manifest is gone: one that was made
//   after the copy, one that the copy knows only as not signed, one that it knows
//   as signed and not as sent, or one that was signed for earlier settings;
// - a song that the copy knows waits for ever, or keeps its fee held;
// - a song is passed over although its files are only slow: one of the new bucket,
//   one that another gateway still has, or any at all while the owner has not
//   given up the old bucket;
// - one minute in which every gateway fails decides for good: at once, or after a
//   restart, or although the file was read in between;
// - the same file is stored in the new bucket during the second look, and the song is
//   given up all the same;
// - after a second return nothing says any more that the first bucket is gone. The
//   feed stops again, a song that the first loss left without files waits for
//   ever, or a song of the second bucket, which still exists, is passed over;
// - nobody can post after it, or its author cannot post it again.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createWalletClient, http, type Hex } from "viem";
import { canonical } from "../packages/community/common.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { postsAbi } from "../packages/community/post-chain.ts";
import type { PostManifest } from "../packages/community/post-manifest.ts";
import { postNewer } from "./fixtures/newer-songs.ts";
import { web2Publisher } from "./fixtures/web2-first-song-chain.ts";
import { FILES_LOST_PATH } from "../packages/community/lost-files.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Miniflare } from "miniflare";
import { indexedPublicPosts, syncPublicPosts } from "../packages/community/post-index.ts";
import { publicPostsProfile } from "../services/first-song-runtime.ts";
import { communityFetch, communityQueue, communityScheduled } from "../services/community-application.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

type Row = Record<string, unknown>;

async function site(t: TestContext, runtime?: Miniflare) {
  const f = await web2FirstSongFixture({ runtime, http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  const said: string[] = [];
  for (const level of ["warn", "error"] as const) t.mock.method(console, level, (line: unknown) => { said.push(String(line)); });
  const { env, db } = f.application, { chain } = f, author = await f.login(), jobs: { jobId?: string }[] = [];
  Object.assign(env, { JOBS: { send: async (job: { jobId?: string }) => { jobs.push(job); } } });
  const tables = async () => {
    const { results } = await db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'd1_%'")
      .all<{ name: string }>();
    return new Map(await Promise.all(results.map(async ({ name }) =>
      [name, (await db.prepare(`SELECT * FROM "${name}"`).all<Row>()).results] as const)));
  };
  /** What a copy of the site has now. The result puts it back. */
  const copy = async () => {
    const kept = await tables(), pins = f.pinJournal((journal) => ["pin_credentials", "funded_pins"].map((name) =>
      [name, journal.prepare(`SELECT * FROM ${name}`).all()] as const));
    return async () => {
      const now = await tables(), changed = [...now].filter(([name, rows]) => JSON.stringify(rows) !== JSON.stringify(kept.get(name) ?? []));
      await db.batch([
        db.prepare("PRAGMA defer_foreign_keys=ON"),
        ...changed.map(([name]) => db.prepare(`DELETE FROM "${name}"`)),
        ...changed.flatMap(([name]) => (kept.get(name) ?? []).map((row) => db
          .prepare(`INSERT INTO "${name}"(${Object.keys(row).map((key) => `"${key}"`)}) VALUES(${Object.keys(row).map(() => "?")})`)
          .bind(...Object.values(row).map((value) => Array.isArray(value) ? new Uint8Array(value) : value)))),
      ]);
      f.pinJournal((journal) => {
        for (const [name, rows] of pins) {
          journal.exec(`DELETE FROM ${name}`);
          for (const row of rows)
            journal.prepare(`INSERT INTO ${name}(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => "?")})`).run(...Object.values(row));
        }
      });
      jobs.length = 0;
      await f.restartLocalPinner!();
    };
  };
  const feed = async () => {
    const response = await f.application.fetch("/api/feed");
    return { status: response.status, text: await response.text() };
  };
  /** One tick. Its queue is delivered only with `deliver`. The minutes between two
   * looks at a file are over, unless a new process looks with its clock `ahead`. */
  const tick = async (deliver = false, ahead?: number) => {
    if (ahead === undefined) await db.prepare(`UPDATE transaction_guards SET guard_id=substr(guard_id,1,length(guard_id)-13)||(CAST(substr(guard_id,-13) AS INTEGER)-300000)
      WHERE guard_id LIKE 'files-unread:%'`).run();
    await db.prepare("UPDATE publication_jobs SET due_at=0,lease_until=0 WHERE phase NOT IN ('published','failed') AND COALESCE(lease_token,'') NOT LIKE 'files-lost:%'").run();
    await communityScheduled(ahead === undefined ? env : { ...env, CLOCK_NOW: () => Date.now() + ahead }).catch((error: unknown) => { said.push(String(error)); });
    for (const body of jobs.splice(0)) if (deliver && body.jobId)
      await communityQueue({ messages: [{ body, ack() {}, retry() {} }] } as never, env).catch((error: unknown) => { said.push(String(error)); });
    await chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
  };
  const settle = async (what: string, over: () => Promise<unknown>, deliver = false) => {
    for (let run = 0; run < 10; run++) {
      if (await over()) return;
      await tick(deliver);
    }
    const songs = await db.prepare(`SELECT j.phase,j.error_code,j.attempts,j.progress_json,
      (SELECT json_group_array(json_array(e.step,e.status,e.error_code)) FROM external_operations e WHERE e.job_id=j.job_id) AS steps FROM publication_jobs j`).all();
    assert.fail(`${what} does not end:\n${said.slice(-8).join("\n")}\n${JSON.stringify(songs.results)}`);
  };
  const postOf = async (jobId: string) => (await db
    .prepare("SELECT s.post_id FROM media_submissions s JOIN publication_jobs j ON j.submission_id=s.submission_id WHERE j.job_id=?")
    .bind(jobId).first<string>("post_id"))!;
  const publish = async (options: Parameters<typeof f.publish>[1] = {}) => {
    const { jobId } = await f.publish(author, options);
    return { jobId, postId: await postOf(jobId) };
  };
  const passed = async () => (await db.prepare("SELECT guard_id FROM transaction_guards WHERE guard_id LIKE 'files-lost:%'").all<{ guard_id: string }>())
    .results.map(({ guard_id }) => guard_id.split(":").at(-1));
  /** Which manifests the index has read. The feed lists only songs that the site itself knows
   * as published, so none that was posted after the copy. */
  const indexed = async () => (await db.prepare("SELECT post_id FROM public_post_revisions WHERE quarantined=0").all<{ post_id: string }>()).results.map(({ post_id }) => post_id);
  /** A new song of the same recording goes out, and the feed shows it and not the lost one. */
  const goesOn = async (lost: string) => {
    const next = await publish(), { status, text } = await feed();
    assert.equal(status, 200, text);
    assert.ok(text.includes(next.postId), "the feed shows the next song");
    assert.equal(text.includes(lost), false, "and not the lost one");
  };
  return { f, db, chain, copy, feed, tick, settle, publish, postOf, passed, indexed, goesOn };
}
type Site = Awaited<ReturnType<typeof site>>;

const hidden = async (s: Site) => {
  const { status, text } = await s.feed();
  assert.equal(status, 200, text);
  assert.deepEqual(JSON.parse(text).posts, []);
  assert.ok(await s.db.prepare("SELECT 1 FROM public_post_revisions WHERE quarantined=1").first());
};

async function revise({ chain: { client, contents, rpc } }: Site, post: PostManifest, revision: number) {
  const wallet = createWalletClient({ account: web2Publisher, chain: client.chain, transport: http(client.chain!.rpcUrls.default.http[0]) });
  const bytes = new TextEncoder().encode(canonical({ ...post, revision })), pin = await preparePin(bytes, "application/json");
  const hash = await wallet.writeContract({
    address: post.postsContract as Hex, abi: postsAbi, functionName: "publishRevision",
    args: [post.communityId as Hex, post.postId as Hex, BigInt(revision - 1), BigInt(post.configurationRevision),
      post.authorId as Hex, 0, pin.sha256, pin.uri], gas: 1_000_000n, gasPrice: 1_000_000n,
  });
  const receipt = await client.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success");
  await rpc("evm_mine");
  return { cid: pin.uri.slice(7), restore: () => contents.set(pin.uri.slice(7), bytes), block: Number(receipt.blockNumber) };
}

test("an unreadable revision hides only its song across restart, recovery and chain rewind", { timeout: 300_000 }, async (t) => {
  const dir = await mkdtemp(tmpdir() + "/song-index-");
  const open = () => new Miniflare({ modules: true, script: "export default {fetch(){return new Response()}}", compatibilityDate: "2026-08-06",
    d1Databases: ["DB"], r2Buckets: ["MEDIA"], d1Persist: dir + "/db", r2Persist: dir + "/media" });
  let runtime = open();
  t.after(async () => { await runtime.dispose(); await rm(dir, { recursive: true, force: true }); });
  const s = await site(t, runtime), { client, rpc } = s.chain, older = await s.publish(), changed = await s.publish();
  const { deployment, configuration } = s.f.application, config = configuration();
  const env = s.f.application.env;
  const reopen = async () => {
    await runtime.dispose();
    runtime = open();
    Object.assign(env, { DB: await runtime.getD1Database("DB"), MEDIA: await runtime.getR2Bucket("MEDIA") });
  };
  const list = async () => {
    const response = await communityFetch(new Request(deployment.origin + "/api/feed"), env);
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return (JSON.parse(text).posts as { manifest: { postId: string } }[]).map(p => p.manifest.postId);
  };
  assert.deepEqual(await list(), [changed.postId, older.postId]);
  const post: PostManifest = JSON.parse((await s.db.prepare("SELECT manifest_json FROM public_post_revisions WHERE post_id=?")
    .bind(changed.postId).first<string>("manifest_json"))!);
  const missing = await revise(s, post, 2);
  await postNewer(s.f, post, 1, s.db);
  // A gateway consumes the scan budget. The next block must wait, unmarked.
  let now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  const scan = await syncPublicPosts(s.db, client, publicPostsProfile(deployment), [config], config, async () => {
    now += 13_000;
    return new Response(null, { status: 404 });
  }).finally(() => clock.mock.restore());
  assert.equal(scan.caughtUp, false);
  assert.equal(await s.db.prepare("SELECT MAX(CAST(block_number AS INTEGER)) AS b FROM public_post_revisions").first("b"), missing.block);
  const [later, ...rest] = await list();
  assert.ok(later && later !== changed.postId);
  assert.deepEqual(rest, [older.postId]);
  // Reopen the database with batch 30's unchanged reader. A marker or an
  // older revision in its view makes this proof fail even after the file returns.
  await reopen();
  const rollback = async () => (await indexedPublicPosts(env.DB, client, publicPostsProfile(deployment),
    [config], config, await client.getBlockNumber() - 1n)).map(({ post }) => post.postId);
  assert.deepEqual(await rollback(), [later, older.postId]);
  missing.restore();
  assert.deepEqual(await rollback(), [later, older.postId]);
  await reopen();
  // The third gateway takes longer than the old retry budget. Sign-in cleanup
  // must finish while that read is still in progress.
  s.chain.slowDocuments.set(missing.cid, 9_000);
  assert.ok((await env.DB.prepare("UPDATE community_sessions SET expires_at=0").run()).meta.changes);
  const tick = communityScheduled(env);
  await new Promise(resolve => setTimeout(resolve, 5_000));
  const expired = await env.DB.prepare("SELECT 1 FROM community_sessions WHERE expires_at=0").first();
  await tick;
  assert.equal(expired, null);
  s.chain.slowDocuments.clear();
  assert.deepEqual(await rollback(), [later, changed.postId, older.postId]);
  assert.deepEqual(await list(), [later, changed.postId, older.postId]);
  const replaced = await revise(s, post, 3);
  assert.deepEqual(await list(), [later, older.postId]);
  await rpc("anvil_reorg", [Number(await rpc("eth_blockNumber")) - replaced.block + 1, []]);
  replaced.restore();
  await communityScheduled(env);
  assert.deepEqual(await list(), [later, changed.postId, older.postId]);
  assert.equal(await env.DB.prepare("SELECT MAX(revision) AS r FROM public_post_revisions WHERE post_id=?").bind(changed.postId).first("r"), 2);
});

test("the feed goes on past a song that was posted after the copy", { timeout: 300_000 }, async (t) => {
  const s = await site(t), back = await s.copy(), { postId } = await s.publish();
  await s.feed();
  const post = JSON.parse((await s.db.prepare("SELECT manifest_json FROM public_post_revisions WHERE post_id=?")
    .bind(postId).first<string>("manifest_json"))!);
  await back();
  await s.f.replaceStorage();
  await hidden(s);
  await s.settle("the lost post", async () => (await s.passed()).includes(postId));
  assert.deepEqual(await s.passed(), [postId]);
  await s.goesOn(postId);
  const before = await s.feed();
  (await revise(s, post, 2)).restore();
  assert.deepEqual(await s.feed(), before, "a later event for the lost post leaves the other song visible");
  assert.equal(await s.db.prepare("SELECT revision FROM public_post_revisions WHERE community_id=? AND post_id=?")
    .bind(post.communityId, postId).first("revision"), 2, "the later manifest was indexed even without its catalogue entry");
});

test("one failed look at a lost bucket's files decides nothing, and an answer starts from zero", { timeout: 300_000 }, async (t) => {
  const s = await site(t), { contents } = s.chain, back = await s.copy(), minute = 60_000,
    gone = await s.publish(), before = new Set(contents.keys());
  await back();
  const slow = await s.publish(), files = [...contents].filter(([cid]) => !before.has(cid)),
    at = async (minutes: number) => {
      await s.tick(false, minutes * minute);
      return s.passed();
    };
  assert.ok(files.length > 0);
  await back();
  await s.f.replaceStorage();
  await hidden(s);
  assert.deepEqual(await at(0), [], "the first look decides nothing");
  assert.deepEqual(await at(4), [], "nor does another one too soon");
  await hidden(s);
  for (const [cid, bytes] of files) contents.set(cid, bytes);
  assert.deepEqual(await at(5.1), [gone.postId], "the second look decides, and the other song has an answer");
  for (const [cid] of files) contents.delete(cid);
  assert.deepEqual(await at(5.2), [gone.postId]);
  assert.deepEqual(await at(9), [gone.postId], "its first failed look before the answer does not count");
  for (const [cid, bytes] of files) contents.set(cid, bytes);
  await s.tick();
  const { status, text } = await s.feed();
  assert.equal(status, 200, text);
  assert.deepEqual(await s.indexed(), [slow.postId]);
});

test("a song whose file is stored again during the second look is waited for", { timeout: 300_000 }, async (t) => {
  const s = await site(t), { contents } = s.chain, { env } = s.f.application, before = new Set(contents.keys()),
    back = await s.copy(), { postId } = await s.publish(), files = [...contents].filter(([cid]) => !before.has(cid));
  await back();
  await s.f.replaceStorage();
  await hidden(s);
  await s.tick();
  assert.deepEqual(await s.passed(), []);
  // The pin service has answered, and the gateways are asked now.
  const service = env.COMMUNITY_PIN_SERVICE!;
  let stored = false;
  env.COMMUNITY_PIN_SERVICE = { fetch: async (request: Request) => {
    const asked = new URL(request.url).pathname === FILES_LOST_PATH
        ? (await request.clone().json() as { body: { manifestUri?: string } }).body.manifestUri : undefined,
      response = await service.fetch(request);
    if (asked && !stored) {
      stored = true;
      s.f.pinJournal((journal) => {
        journal.prepare("INSERT INTO funded_pins VALUES('again','r','g',?,'confirmed',NULL,NULL,1)").run(JSON.stringify({ uri: asked }));
        journal.prepare("INSERT INTO pin_credentials VALUES('again',2)").run();
      });
    }
    return response;
  } } as unknown as Fetcher;
  await s.tick();
  assert.ok(stored);
  for (let run = 0; run < 2; run++) await s.tick();
  assert.deepEqual(await s.passed(), []);
  for (const [cid, bytes] of files) contents.set(cid, bytes);
  await s.tick();
  const { status, text } = await s.feed();
  assert.equal(status, 200, text);
  assert.deepEqual(await s.indexed(), [postId]);
});

// The lost site has finished the song, so the recognition service holds it as posted.
for (const [known, at] of [["as not signed", "publication"], ["as only begun", undefined]] as const)
  test(`the feed goes on past a song that the copy knows ${known}`, { timeout: 300_000 }, async (t) => {
    const s = await site(t);
    let back: (() => Promise<void>) | undefined;
    const { jobId, postId } = await s.publish({ deliver: async (id, run) => {
      if (!at || (await loadJob(s.db, id)).phase === at) back ??= await s.copy();
      await run();
    } });
    await back!();
    assert.notEqual((await loadJob(s.db, jobId)).phase, "published");
    await s.f.replaceStorage();
    await hidden(s);
    await s.settle("the song", async () => (await loadJob(s.db, jobId)).phase === "failed", true);
    await s.settle("the feed", async () => (await s.feed()).status === 200, true);
    assert.equal(await s.db.prepare("SELECT error_code FROM publication_jobs WHERE job_id=?").bind(jobId).first("error_code"), "publication_storage_replaced");
    assert.deepEqual(await s.passed(), [postId]);
    await s.goesOn(postId);
  });

for (const [known, later] of [["as signed and not as sent", false], ["as signed for earlier settings", true]] as const)
  test(`the feed goes on past a song that the copy knows ${known}`, { timeout: 300_000 }, async (t) => {
    const s = await site(t), { client } = s.chain;
    s.chain.dropNextBroadcast();
    const { jobId, postId } = await s.publish({ stopWhenPostUnconfirmed: true }),
      operation = async () => (await s.db.prepare(
        `SELECT e.prepared_json,r.status,r.actual FROM external_operations e JOIN spending_reservations r ON r.reservation_id=e.operation_id||':fee'
         WHERE e.job_id=? AND e.step='publication'`).bind(jobId).first<{ prepared_json: string; status: string; actual: string | null }>())!,
      { signedTransaction, transactionHash } = JSON.parse((await operation()).prepared_json).replay as { signedTransaction: Hex; transactionHash: Hex };
    await client.sendRawTransaction({ serializedTransaction: signedTransaction });
    const receipt = await client.waitForTransactionReceipt({ hash: transactionHash });
    assert.equal(receipt.status, "success");
    if (later) await s.chain.nextRevision();
    else await s.db.prepare("DELETE FROM transaction_guards WHERE guard_id LIKE 'publisher:%' AND substr(guard_id,-66)=?").bind(transactionHash).run();
    await s.chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
    await s.f.replaceStorage();
    await hidden(s);
    await s.settle("the lost post", async () => (await s.passed()).includes(postId));
    const { phase } = await loadJob(s.db, jobId), { status, actual } = await operation();
    assert.deepEqual([phase, status, actual], ["failed", "settled", (receipt.gasUsed * receipt.effectiveGasPrice).toString()]);
    assert.equal((await s.db.prepare("SELECT error_code FROM publication_jobs WHERE job_id=?").bind(jobId).first("error_code")), "publication_storage_replaced");
    await s.goesOn(postId);
  });

test("a song of the new bucket is waited for, and one beside it that is gone is passed", { timeout: 300_000 }, async (t) => {
  const s = await site(t), back = await s.copy(), gone = await s.publish(), { contents } = s.chain;
  await back();
  await s.f.replaceStorage();
  const old = new Set(contents.keys()), slow = await s.publish(),
    files = [...contents].filter(([cid]) => !old.has(cid));
  assert.ok(files.length > 0);
  for (const [cid] of files) contents.delete(cid);
  await hidden(s);
  await s.settle("the lost song", async () => (await s.passed()).length > 0);
  for (let run = 0; run < 3; run++) {
    await hidden(s);
    await s.tick();
  }
  assert.deepEqual(await s.passed(), [gone.postId], "only the lost one is passed");
  for (const [cid, bytes] of files) contents.set(cid, bytes);
  await s.tick();
  const { status, text } = await s.feed();
  assert.equal(status, 200, text);
  assert.deepEqual([text.includes(slow.postId), text.includes(gone.postId)], [true, false]);
});

for (const [why, given] of [["while the old bucket is not given up", false], ["when another gateway still has it", true]] as const)
  test(`a song that was posted after the copy is not passed over ${why}`, { timeout: 300_000 }, async (t) => {
    const s = await site(t), { contents } = s.chain, before = new Set(contents.keys()),
      back = await s.copy(), { postId } = await s.publish(), files = [...contents].filter(([cid]) => !before.has(cid));
    await back();
    if (given) await s.f.replaceStorage();
    else for (const [cid] of files) contents.delete(cid);
    await hidden(s);
    if (!given) for (let run = 0; run < 3; run++) {
      await s.tick();
      await hidden(s);
    }
    for (const [cid, bytes] of files) contents.set(cid, bytes);
    await s.tick();
    assert.deepEqual(await s.passed(), []);
    const { status, text } = await s.feed();
    assert.equal(status, 200, text);
    assert.deepEqual(await s.indexed(), [postId]);
  });

test("after a second return the first bucket stays given up, and the second one does not", { timeout: 300_000 }, async (t) => {
  const s = await site(t), { contents, client } = s.chain, first = await s.copy(), gone = await s.publish();
  await first();
  await s.f.replaceStorage();
  // This copy is older than the first look of the tick, and than the next song.
  const second = await s.copy(), old = new Set(contents.keys()), slow = await s.publish(),
    files = [...contents].filter(([cid]) => !old.has(cid));
  await second();
  await s.f.replaceStorage({ last: 2 });
  for (const [cid] of files) contents.delete(cid);
  await hidden(s);
  for (let run = 0; run < 2; run++) await s.tick();
  assert.deepEqual(await s.passed(), [], "both were posted within ten minutes of the choice, so nothing tells them apart");

  // As if the choice had come long after the first song, and long before the next.
  const logs = await client.getLogs({ address: s.f.application.deployment.posts.address, fromBlock: 0n }),
    times = await Promise.all([gone, slow].map(async ({ postId }) => {
      const { blockNumber } = logs.find(({ topics }) => (topics as readonly string[]).includes(postId))!;
      return Number((await client.getBlock({ blockNumber })).timestamp);
    }));
  assert.ok(times[0]! < times[1]!);
  s.f.pinJournal((journal) => journal.prepare("UPDATE pin_buckets_gone SET noted_at=?").run(times[1]! * 1000 + 10 * 60_000));
  await s.settle("the lost song", async () => (await s.passed()).length > 0);
  for (let run = 0; run < 2; run++) await s.tick();
  assert.deepEqual(await s.passed(), [gone.postId]);
  for (const [cid, bytes] of files) contents.set(cid, bytes);
  await s.tick();
  const { status, text } = await s.feed();
  assert.equal(status, 200, text);
  assert.deepEqual(await s.indexed(), [slow.postId]);
});

test("a song that the first loss left without files ends also after a second return", { timeout: 300_000 }, async (t) => {
  const s = await site(t), stopped = new Error("this is the state");
  let jobId = "";
  await assert.rejects(s.publish({ deliver: async (id, run) => {
    jobId = id;
    if ((await loadJob(s.db, id)).phase === "publication") throw stopped;
    await run();
  } }), stopped);
  await s.f.replaceStorage();
  const second = await s.copy();
  await second();
  await s.f.replaceStorage({ last: 2 });
  await s.settle("the song", async () => (await loadJob(s.db, jobId)).phase === "failed", true);
  assert.equal(await s.db.prepare("SELECT error_code FROM publication_jobs WHERE job_id=?").bind(jobId).first("error_code"), "publication_storage_replaced");
  await s.goesOn(await s.postOf(jobId));
});
