// The end of recognition reaches the community at once instead of at its next
// look.
//
// Ways this can fail:
// - the community still waits out its pause, after a song that is ready or one
//   that is refused;
// - a look that is running swallows the call;
// - a community that is silent, older or failing repeats or delays recognition;
// - waiting for one community holds up the songs of all others;
// - the call moves a song that waits for something else, or a finished one;
// - somebody other than the recognition service can call.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { PERMISSION_ENDED } from "../packages/community/publication-permission.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import type { ProviderTransport } from "../packages/moderation/provider-http.ts";
import { authorizeCanonicalRequest, signCanonicalRequest } from "../packages/recognition/canonical-protocol.ts";
import { canonicalCommunityClient } from "../packages/recognition/canonical-transport.ts";
import { reservationId } from "../packages/recognition/intent.ts";
import { communityCanonicalFetch } from "../services/community-canonical.ts";
import { wakeAfterRecognition } from "../services/community-jobs.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { otherOwner, reservationFixture, reservationSigner } from "./recognition-reservation-fixture.ts";
import { drive, rows, submit } from "./recognition-reservation-helpers.ts";

interface Wake { jobId: string; revision?: number }
const music = { status: { code: 0 }, metadata: { music: [{ acrid: "external-track" }] } };

/** A song that waits for recognition, and its community behind the signed way. */
async function parked(t: TestContext, answer?: unknown) {
  const f = await reservationFixture({ diagnostics: () => {}, ...(answer ? { wrapProvider: (inner: ProviderTransport): ProviderTransport => ({
    request: async (request: Request) => new URL(request.url).pathname === "/v1/identify" ? Response.json(answer) : inner.request(request),
  }) } : {}) });
  t.after(f.dispose);
  const song = await submit(f), { f: app } = song.app, { db } = app.community, sent: Wake[] = [], pauses: number[] = [], asked: string[] = [];
  const queue = { send: async (message: Wake, options?: QueueSendOptions) => {
    sent.push(message);
    pauses.push(options?.delaySeconds ?? 0);
  } };
  const site = { refuses: false };
  const client = canonicalCommunityClient({ signer: reservationSigner, currentConfiguration: app.current,
    chain: { client: app.posts.client, posts: { ...app.posts.profile }, ipfs: app.managed.service.pinTransport },
    transport: async (request) => {
      const { action } = (JSON.parse(await request.clone().text()) as { payload: { action: string } }).payload;
      asked.push(action);
      if (action === "wake" && site.refuses) return new Response(null, { status: 403 });
      return communityCanonicalFetch(request, app.ports.catalog!, "managed", undefined, (jobId) => wakeAfterRecognition(db, queue, jobId));
    } });
  const community = song.intent.communityId as string, id = reservationId(song.intent);
  f.communityOverrides.set(community, client);
  assert.equal(await song.app.deliver(song.jobId), "ack");
  const job = () => loadJob(db, song.jobId);
  assert.equal((await job()).phase, "uncertain");
  /** Recognition alone, until it has ended. The community does not look. */
  const recognise = async (end: string) => {
    const ended = async () => (await rows(f.db, "shared_recognition_reservations"))[0]!.state === end;
    for (let round = 0; round < 45; round++) {
      await f.recoverShared();
      for (let n = 0; n < 6 && f.wakes.length; n++) {
        await f.deliverShared();
        if (await ended()) return;
      }
    }
    assert.fail(`recognition did not end as ${end}`);
  };
  /** The queue message of an ended reservation once more: what became of it. */
  const again = async () => {
    const outcome: string[] = [];
    await f.runShared(id, { ack: () => { outcome.push("ack"); }, retry: () => { outcome.push("retry"); } });
    return outcome;
  };
  return { f, song, db, sent, pauses, asked, site, client, community, job, recognise, again, queue };
}

for (const [end, answer] of [["ready", undefined], ["held", music]] as const)
  test(`the community's next look is queued as soon as a song is ${end}`, { timeout: 180_000 }, async (t) => {
    const p = await parked(t, answer);
    const { revision } = await p.job();
    assert.deepEqual(p.sent, []);
    await p.recognise(end);
    assert.deepEqual(p.sent, [{ jobId: p.song.jobId, revision }], "one message, for the parked revision");
    assert.deepEqual(p.pauses, [0]);
    assert.equal((await p.job()).revision, revision, "the call itself changes nothing");
    await p.song.app.deliver(p.song.jobId);
    const { phase } = await p.job();
    const ended = await p.db.prepare("SELECT phase,error_code FROM publication_jobs WHERE job_id=?").bind(p.song.jobId).first();
    // Recognition holds its reservation. The song itself ends with the reason.
    if (end === "held") assert.deepEqual(ended, { phase: "failed", error_code: "recognition_music_match" });
    else assert.ok(!["uncertain", "catalog_reserve", "held", "failed", "blocked"].includes(phase), phase);
    // The message with the pause arrives later and meets a newer revision.
    assert.notEqual((await p.job()).revision, revision);
  });

test("a look that is running when recognition ends is followed by another one after two seconds", { timeout: 180_000 }, async (t) => {
  const p = await parked(t), { ports } = p.song.app.f, transport = ports.catalog!.transport!;
  const { revision } = await p.job();
  let during = 0;
  // The site has asked and got "not yet"; recognition ends before it parks.
  ports.catalog!.transport = async (request) => {
    const response = await transport(request);
    if (during++) return response;
    const pending = new Response(await response.arrayBuffer(), response);
    await p.recognise("ready");
    return pending;
  };
  await p.song.app.deliver(p.song.jobId);
  ports.catalog!.transport = transport;
  assert.ok(during > 0);
  const job = await p.job();
  assert.deepEqual([job.phase, job.revision], ["uncertain", revision + 1], "the look came too early and parked the song again");
  assert.deepEqual(p.sent, [{ jobId: p.song.jobId, revision: job.revision }], "for exactly this park");
  assert.deepEqual(p.pauses, [2]);
  await p.song.app.deliver(p.song.jobId);
  assert.ok(!["uncertain", "catalog_reserve"].includes((await p.job()).phase));
});

test("a run calls once and ends, so another song's message does not wait", { timeout: 180_000 }, async (t) => {
  const p = await parked(t), other = await submit(p.f, 0, "distinct");
  await p.recognise("ready");
  assert.equal(await other.app.deliver(other.jobId), "ack");
  p.asked.length = 0;
  p.f.sends.length = 0;
  assert.deepEqual(await p.again(), ["ack"]);
  assert.equal(p.asked.filter((action) => action === "wake").length, 1);
  assert.deepEqual(p.f.sends, [], "nothing of its own in the recognition queue");
  await p.f.runShared(reservationId(other.intent));
  const row = (await rows(p.f.db, "shared_recognition_reservations")).find((entry) => entry.job_id === other.jobId)!;
  assert.notEqual(row.state, "queued");
});

test("a community that refuses the call or fails repeats nothing and still looks by itself", { timeout: 180_000 }, async (t) => {
  const p = await parked(t);
  p.site.refuses = true;
  await p.recognise("ready");
  assert.equal(p.asked.filter((action) => action === "wake").length, 1, "a refusal is not asked again");
  assert.deepEqual(p.sent, []);
  const counts = { ...p.f.counts };
  p.f.communityOverrides.set(p.community, { ...p.client, wake: async () => { throw new Error("connection lost"); } });
  assert.deepEqual(await p.again(), ["ack"]);
  assert.deepEqual(p.f.counts, counts);
  assert.equal((await drive(p.f, p.song.jobId)).phase, "published");
  assert.deepEqual([p.f.counts.identifies, p.f.counts.uploads], [counts.identifies, counts.uploads], "nothing is asked or sent twice");
});

test("only a song that waits for recognition is moved", { timeout: 180_000 }, async (t) => {
  const p = await parked(t), wake = (id: string) => wakeAfterRecognition(p.db, p.queue, id);
  await wake("unknown-job");
  await p.db.prepare("UPDATE publication_jobs SET error_code=? WHERE job_id=?").bind(PERMISSION_ENDED, p.song.jobId).run();
  await wake(p.song.jobId);
  assert.deepEqual(p.sent, [], "it waits for the owner's permission");
  await p.db.prepare("UPDATE publication_jobs SET error_code='catalog_pending' WHERE job_id=?").bind(p.song.jobId).run();
  await wake(p.song.jobId);
  assert.equal(p.sent.length, 1);
  assert.equal((await drive(p.f, p.song.jobId)).phase, "published");
  p.sent.length = 0;
  await wake(p.song.jobId);
  assert.deepEqual(p.sent, [], "it is finished");
});

test("only the recognition service may call", async (t) => {
  const p = await parked(t), config = await p.song.app.f.current();
  const other = { ...config, policies: { ...config.policies, moderationSigner: otherOwner.address.toLowerCase() } } as typeof config;
  const body = { jobId: p.song.jobId };
  await authorizeCanonicalRequest(await signCanonicalRequest(otherOwner, other, "read", body), other);
  await authorizeCanonicalRequest(await signCanonicalRequest(reservationSigner, other, "wake", body), other);
  await assert.rejects(async () => authorizeCanonicalRequest(await signCanonicalRequest(otherOwner, other, "wake", body), other),
    { code: "canonical_caller_forbidden" });
});

test("the installed application puts the next look into its own queue", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2 });
  t.after(f.close);
  const { env, db } = f.application, jobs = env.JOBS as unknown as { send(message: Wake): Promise<unknown> };
  const send = jobs.send.bind(jobs), immediate: Wake[] = [];
  jobs.send = async (message: Wake, options?: { delaySeconds?: number }) => {
    if (!options?.delaySeconds) immediate.push(message);
    return send(message);
  };
  let woken = 0;
  const { job } = await f.publish(await f.login(), {
    async deliver(id, run) {
      const now = await loadJob(db, id);
      // A parked song gets a message without a pause from nobody but the call.
      if (now.phase === "uncertain" && immediate.some((m) => m.jobId === id && m.revision === now.revision)) woken++;
      return run();
    },
  });
  assert.equal(job.phase, "published");
  assert.equal(woken, 1);
});
