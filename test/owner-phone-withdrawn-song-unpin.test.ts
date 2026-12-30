import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ownerBudgetKey } from "../packages/release/owner-grant.ts";
import { ScheduledJobs } from "../services/scheduled-jobs.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { communityScheduled } from "../services/community-application.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

type Fixture = Awaited<ReturnType<typeof web2FirstSongFixture>>;

async function listed(f: Fixture) {
  const response = await f.application.fetch("/api/feed");
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json() as { posts: { manifest: { postId: string } }[] }).posts.map(post => post.manifest.postId);
}

async function maintain(t: TestContext, f: Fixture) {
  // Unrelated jobs can fail in this fixture. Check the scheduler's own
  // report after its notice period for failures that invalidate this tick.
  let now = Date.now();
  const jobs = new ScheduledJobs(() => now, line => t.diagnostic(line));
  await communityScheduled(f.application.env, undefined, jobs).catch(error => t.diagnostic(String(error)));
  now += 60_000;
  assert.deepEqual(jobs.failing().filter(({ job }) => job === "authority" || job === "upload_cleanup"), []);
}

function watchPins(f: Fixture) {
  const { env } = f.application, service = env.COMMUNITY_PIN_SERVICE!;
  let attempts = 0;
  env.COMMUNITY_PIN_SERVICE = {
    ...service,
    fetch: async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname === "/v1/owner-releases/pin/remove") attempts++;
      return service.fetch(input as never, init as never);
    },
  } as typeof service;
  return () => {
    assert.equal(attempts, 0);
    assert.equal(f.pinJournal(pins => pins.prepare("SELECT count(*) AS n FROM video_pin_removals").get()!.n), 0);
    for (const pin of f.sentPins()) assert.ok(f.chain.contents.has(pin.uri.slice(7)), pin.uri);
  };
}

test("withdrawing both songs hides each immediately and keeps paid files including shared audio", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  t.mock.method(console, "warn", () => {});

  const owner = await f.login();
  const controller = await f.login("controller");
  const first = await f.publish(owner);
  assert.equal(first.job.phase, "published");
  const firstPins = f.sentPins().map((pin) => ({ ...pin }));
  assert.equal(firstPins.length, 3);

  // Publish a second song using the same recording (shared audio CID, distinct manifest CID).
  const second = await f.publish(owner);
  assert.equal(second.job.phase, "published");
  const secondPins = f.sentPins().slice(firstPins.length);
  const audioUri = firstPins.find((pin) => pin.type === "audio/mpeg")!.uri;
  const firstManifestUri = firstPins.filter((pin) => pin.type === "application/json").at(-1)!.uri;
  const secondManifestUri = secondPins.filter((pin) => pin.type === "application/json").at(-1)!.uri;
  assert.notEqual(firstManifestUri, secondManifestUri);
  assert.ok(f.chain.contents.has(audioUri.slice(7)));
  assert.ok(f.chain.contents.has(firstManifestUri.slice(7)));
  assert.ok(f.chain.contents.has(secondManifestUri.slice(7)));

  const postIdOf = async (submissionId: string) => {
    const row = await f.application.db
      .prepare("SELECT post_id FROM media_submissions WHERE submission_id=?")
      .bind(submissionId)
      .first<{ post_id: string }>();
    assert.ok(row?.post_id);
    return row.post_id;
  };
  const firstPostId = await postIdOf(first.submissionId);
  const secondPostId = await postIdOf(second.submissionId);

  assert.deepEqual((await listed(f)).sort(), [firstPostId, secondPostId].sort());
  const { env, grant } = f.application, retained = watchPins(f);
  const receipts = async () => Promise.all([first, second].map(song => f.assertLocalPinReceipts(song.jobId)));
  const before = await receipts();
  const withdraw = async (postId: string, remaining: string[]) => {
    const pending: Promise<unknown>[] = [];
    env.LIVE_WAIT_UNTIL = work => { pending.push(work); };
    const response = await controller.write(`/api/operator/songs/${postId}/withdraw`, "POST", "{}", {
      "content-type": "application/json",
    });
    delete env.LIVE_WAIT_UNTIL;
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await listed(f), remaining);
    await Promise.all(pending);
    retained();
    for (let tick = 0; tick < 2; tick++) {
      await maintain(t, f);
      retained();
    }
    assert.deepEqual(await listed(f), remaining);
    assert.deepEqual(await receipts(), before);
  };
  await withdraw(firstPostId, [secondPostId]);
  await withdraw(secondPostId, []);
  for (const { jobId } of [first, second]) {
    for (const role of ["audio", "lyrics", "post_manifest"] as const) {
      const holds = await f.localPinHolds(jobId, role);
      assert.deepEqual(holds, [
        { reservation_id: ":adds", ...ownerBudgetKey(grant, "pin_adds"), status: "settled" },
        { reservation_id: ":bytes", ...ownerBudgetKey(grant, "pin_bytes"), status: "settled" },
      ]);
    }
  }
});

test("withdrawal hides a posted song immediately but keeps its files through catalog confirmation and retry", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  const owner = await f.login(), controller = await f.login("controller");
  const { db, env } = f.application;
  const retained = watchPins(f);
  let withdrawn = false;
  const song = await f.publish(owner, {
    async deliver(jobId, run) {
      if (withdrawn || (await loadJob(db, jobId)).phase !== "catalog_confirm") return run();
      const posts = await listed(f);
      assert.equal(posts.length, 1);
      assert.equal(f.sentPins().length, 3);
      const pending: Promise<unknown>[] = [];
      env.LIVE_WAIT_UNTIL = work => { pending.push(work); };
      const response = await controller.write(`/api/operator/songs/${posts[0]}/withdraw`, "POST", "{}", {
        "content-type": "application/json",
      });
      delete env.LIVE_WAIT_UNTIL;
      assert.equal(response.status, 200, await response.clone().text());
      withdrawn = true;
      assert.deepEqual(await listed(f), []);
      await Promise.all(pending);
      retained();

      // The next scheduled cleanup can run while confirmation awaits a retry.
      const transport = env.CATALOG_TRANSPORT;
      env.CATALOG_TRANSPORT = async () => { throw new Error("connection lost"); };
      await run().finally(() => { env.CATALOG_TRANSPORT = transport; });
      assert.equal((await loadJob(db, jobId)).phase, "uncertain");
      await maintain(t, f);
      retained();
    },
  });
  assert.ok(withdrawn);
  assert.equal(song.job.phase, "published");
  await maintain(t, f);
  retained();
  await f.assertLocalPinReceipts(song.jobId);
  assert.deepEqual(await listed(f), []);
});
