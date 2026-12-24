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
// - a song is passed over whose files the site is just storing again;
// - after a second return nothing says any more that the first bucket is gone. The
//   feed stops again, a song that the first loss left without files waits for
//   ever, or a song of the second bucket, which still exists, is passed over;
// - nobody can post after it, or its author cannot post it again.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Hex } from "viem";
import { loadJob } from "../packages/community/publication-store.ts";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

type Row = Record<string, unknown>;

async function site(t: TestContext) {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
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
  /** One tick. Its queue is delivered only with `deliver`. */
  const tick = async (deliver = false) => {
    await db.prepare("UPDATE publication_jobs SET due_at=0,lease_until=0 WHERE phase NOT IN ('published','failed')").run();
    await communityScheduled(env).catch((error: unknown) => { said.push(String(error)); });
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
  /** A new song of the same recording goes out, and the feed shows it and not the lost one. */
  const goesOn = async (lost: string) => {
    const next = await publish(), { status, text } = await feed();
    assert.equal(status, 200, text);
    assert.ok(text.includes(next.postId), "the feed shows the next song");
    assert.equal(text.includes(lost), false, "and not the lost one");
  };
  return { f, db, chain, copy, feed, tick, settle, publish, postOf, passed, goesOn, said };
}
type Site = Awaited<ReturnType<typeof site>>;

const STOPS = { status: 503, code: "public_ipfs_unavailable" };
const stops = async (s: Site) => {
  const { status, text } = await s.feed();
  assert.deepEqual({ status, code: text.match(/public_ipfs_unavailable/)?.[0] }, STOPS, text);
};

test("the feed goes on past a song that was posted after the copy", { timeout: 300_000 }, async (t) => {
  const s = await site(t), back = await s.copy(), { postId } = await s.publish();
  await back();
  await s.f.replaceStorage();
  await stops(s);
  await s.settle("the feed", async () => (await s.feed()).status === 200);
  assert.deepEqual(await s.passed(), [postId]);
  await s.goesOn(postId);
});

test("the feed goes on past a song that the copy knows as not signed", { timeout: 300_000 }, async (t) => {
  const s = await site(t);
  let back: (() => Promise<void>) | undefined;
  const { jobId, postId } = await s.publish({ deliver: async (id, run) => {
    if ((await loadJob(s.db, id)).phase === "publication") back ??= await s.copy();
    await run();
  } });
  await back!();
  assert.equal((await loadJob(s.db, jobId)).phase, "publication");
  await s.f.replaceStorage();
  await stops(s);
  await s.settle("the song", async () => (await loadJob(s.db, jobId)).phase === "failed", true);
  await s.settle("the feed", async () => (await s.feed()).status === 200, true);
  assert.equal((await s.db.prepare("SELECT error_code FROM publication_jobs WHERE job_id=?").bind(jobId).first("error_code")), "publication_storage_replaced");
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
    await stops(s);
    await s.settle("the feed", async () => (await s.feed()).status === 200);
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
  await stops(s);
  await s.settle("the lost song", async () => (await s.passed()).length > 0);
  for (let run = 0; run < 3; run++) {
    await stops(s);
    await s.tick();
  }
  assert.deepEqual(await s.passed(), [gone.postId], "only the lost one is passed");
  for (const [cid, bytes] of files) contents.set(cid, bytes);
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
    await stops(s);
    if (!given) for (let run = 0; run < 3; run++) {
      await s.tick();
      await stops(s);
    }
    for (const [cid, bytes] of files) contents.set(cid, bytes);
    await s.tick();
    assert.deepEqual(await s.passed(), []);
    const { status, text } = await s.feed();
    assert.equal(status, 200, text);
    assert.ok(text.includes(postId), "it is shown");
  });

test("a song whose files the site stores again itself is waited for and shown", { timeout: 300_000 }, async (t) => {
  const s = await site(t);
  let back: (() => Promise<void>) | undefined;
  const { jobId, postId } = await s.publish({ deliver: async (_, run) => {
    back ??= await s.copy();
    await run();
  } });
  await back!();
  assert.notEqual((await loadJob(s.db, jobId)).phase, "published");
  await s.f.replaceStorage();
  await stops(s);
  for (let run = 0; run < 2; run++) await s.tick(); // Its own run comes later.
  assert.deepEqual(await s.passed(), []);
  await s.settle("the song", async () => (await s.feed()).status === 200 && (await loadJob(s.db, jobId)).phase === "published", true);
  assert.ok((await s.feed()).text.includes(postId));
  assert.deepEqual(await s.passed(), []);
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
  await stops(s);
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
  const { status, text } = await s.feed();
  assert.equal(status, 200, text);
  assert.deepEqual([text.includes(slow.postId), text.includes(gone.postId)], [true, false]);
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
