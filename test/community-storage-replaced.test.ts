// An owner whose old Filebase bucket is gone goes on with another one. The songs
// run through the application, its queue and the community's own pin service.
//
// Ways this can fail:
// - a song with a file in the old bucket waits for ever;
// - it is posted although nobody can fetch its files;
// - it ends without a reason that lets its author start again;
// - the files of the same recording, posted again, are taken away with the old ones.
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
