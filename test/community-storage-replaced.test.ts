// An owner whose old Filebase bucket is gone goes on with another one. The songs
// run through the application, its queue and the community's own pin service.
//
// Ways this can fail:
// - a song with a file in the old bucket waits for ever;
// - it is posted although nobody can fetch its files;
// - it ends without a reason that lets its author start again;
// - the files of the same recording, posted again, are taken away with the old ones;
// - a song that is signed already ends although another gateway still has its files.
import assert from "node:assert/strict";
import test from "node:test";
import { loadJob, type PublicationJob } from "../packages/community/publication-store.ts";
import { communityQueue, communityScheduled } from "../services/community-application.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

type Job = PublicationJob & { error_code: string | null };
class Reached extends Error {}

for (const [where, loses, wanted] of [
  ["whose upload had no answer", true, (job: Job) => job.phase === "uncertain" && JSON.parse(job.progress_json).resumePhase === "pin_audio"],
  ["whose files were all stored", false, (job: Job) => job.phase === "publication"],
] as const) test(`a song ${where} ends when the old bucket is given up, and its author posts it again`, { timeout: 300_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});
  const owner = await f.login(), { env, db } = f.application, service = env.COMMUNITY_PIN_SERVICE!;
  const read = async (id: string) => await loadJob(db, id) as Job;
  let losing: boolean = loses, jobId = "";
  env.COMMUNITY_PIN_SERVICE = { fetch: async (request: Request) => {
    const response = await service.fetch(request);
    if (losing && new URL(request.url).pathname.startsWith("/v1/owner-releases/pin")) throw new Error("connection lost");
    return response;
  } } as Fetcher;
  await assert.rejects(f.publish(owner, { deliver: async (id, run) => {
    if (wanted(await read(id))) {
      jobId = id;
      throw new Reached();
    }
    await run();
  } }), Reached);
  const adds = f.effects.pinAdds;
  assert.ok(adds > 0, "files were stored in the old bucket");
  losing = false;
  await f.replaceStorage();
  for (let i = 0; i < 5 && (await read(jobId)).phase !== "failed"; i++)
    await communityQueue({ messages: [{ body: { jobId }, ack() {}, retry() {} } as Message<{ jobId: string }>] }, env).catch(() => {});
  const ended = await read(jobId);
  assert.deepEqual([ended.phase, ended.error_code], ["failed", "publication_storage_replaced"]);
  assert.equal(f.effects.pinAdds, adds, "nothing was stored for it in the new bucket");

  const again = await f.publish(owner);
  assert.equal(again.job.phase, "published");
  assert.notEqual(again.jobId, jobId);
  const stored = [...f.chain.contents.keys()];
  await communityScheduled(env).catch(() => {});
  assert.deepEqual([...f.chain.contents.keys()], stored, "the new files stay");
});

for (const [state, included, claimed] of [["on the chain", true, true], ["not sent", false, true], ["not sent and without its nonce", false, false]] as const)
  test(`a signed song of a bucket that is given up is published while its files can be read: ${state}`, { timeout: 300_000 }, async (t) => {
    const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
    t.after(f.close);
    t.mock.method(console, "warn", () => {});
    const { env, db } = f.application, { chain } = f, jobs: object[] = [];
    chain.dropNextBroadcast();
    const { jobId } = await f.publish(await f.login(), { stopWhenPostUnconfirmed: true }),
      { replay } = JSON.parse((await db.prepare("SELECT prepared_json FROM external_operations WHERE job_id=? AND step='publication'")
        .bind(jobId).first<string>("prepared_json"))!) as { replay: { signedTransaction: `0x${string}`; transactionHash: `0x${string}` } };
    if (included) {
      await chain.client.sendRawTransaction({ serializedTransaction: replay.signedTransaction });
      await chain.client.waitForTransactionReceipt({ hash: replay.transactionHash });
    }
    if (!claimed) await db.prepare("DELETE FROM transaction_guards WHERE guard_id LIKE 'publisher:%' AND substr(guard_id,-66)=?").bind(replay.transactionHash).run();
    const files = [...chain.contents];
    await f.replaceStorage();
    for (const [cid, bytes] of files) chain.contents.set(cid, bytes);
    Object.assign(env, { JOBS: { send: async (job: object) => { jobs.push(job); } } });
    const failures: string[] = [];
    // The tick looks first, before the song's own run goes on.
    for (let run = 0; run < 12 && (await loadJob(db, jobId)).phase !== "published"; run++) {
      await chain.mine({ method: "anvil_mine", params: ["0x40", "0x0"] });
      await db.batch([
        db.prepare("DELETE FROM transaction_guards WHERE guard_id LIKE 'outdated-resend:%'"),
        db.prepare("UPDATE publication_jobs SET due_at=0,lease_until=0 WHERE job_id=?").bind(jobId),
      ]);
      await communityScheduled(env).catch((error: unknown) => { failures.push(String(error)); });
      for (const body of jobs.splice(0))
        await communityQueue({ messages: [{ body, ack() {}, retry() {} }] } as never, env).catch((error: unknown) => { failures.push(String(error)); });
    }
    const { phase, error_code } = await loadJob(db, jobId) as Job;
    assert.deepEqual([phase, error_code], ["published", null], failures.slice(-4).join("\n"));
    const feed = await f.application.fetch("/api/feed"), text = await feed.text();
    assert.equal(feed.status, 200, text);
    assert.ok(text.includes(replay.transactionHash), "it is shown");
  });
