import assert from "node:assert/strict";
import test from "node:test";
import { loadJob } from "../packages/community/publication-store.ts";
import { communityScheduled } from "../services/community-application.ts";
import { communityIpfsTransport } from "../services/community-deployment-profile.ts";
import { checkFirstSongPublic } from "../services/community-public.ts";
import { publicPostsProfile } from "../services/first-song-runtime.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";

test("withdrawing a song unpins its files once via the pin queue, retries failure, and keeps shared CIDs", { timeout: 240_000 }, async (t) => {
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
  assert.equal((await f.application.fetch("/api/feed")).status, 200);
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

  // Withdraw the first song as the controller.
  const withdrawFirst = await controller.write(`/api/operator/songs/${firstPostId}/withdraw`, "POST", "{}", {
    "content-type": "application/json",
  });
  assert.equal(withdrawFirst.status, 200, await withdrawFirst.clone().text());

  // Inject one temporary failure on the first pin-removal attempt, then let the next tick retry.
  const pinService = f.application.env.COMMUNITY_PIN_SERVICE!;
  let failedOnce = false;
  const removeCalls: string[] = [];
  const wrappedPinService = {
    ...pinService,
    fetch: async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url).pathname === "/v1/owner-releases/pin/remove") {
        removeCalls.push(new URL(url).pathname);
        if (!failedOnce) {
          failedOnce = true;
          return Response.json({ error: "temporary_pin_failure" }, { status: 503 });
        }
      }
      return pinService.fetch(input as never, init as never);
    },
  } as typeof pinService;
  const envWithFlakyPin = { ...f.application.env, COMMUNITY_PIN_SERVICE: wrappedPinService };

  await communityScheduled(envWithFlakyPin).catch(() => {});
  assert.equal(failedOnce, true, "withdrawn song unpin should have been attempted");
  // Retry tick finishes the failed step.
  await communityScheduled(envWithFlakyPin).catch(() => {});

  // First song's unique manifest is unpinned; shared audio CID and second song's manifest remain pinned.
  assert.equal(f.chain.contents.has(firstManifestUri.slice(7)), false, "withdrawn song manifest must be unpinned");
  assert.equal(f.chain.contents.has(audioUri.slice(7)), true, "shared audio CID must remain pinned for second song");
  assert.equal(f.chain.contents.has(secondManifestUri.slice(7)), true, "second song manifest must remain pinned");

  // Running scheduled maintenance again sends no further unpin requests for the already-unpinned song.
  const callsBeforeIdle = removeCalls.length;
  await communityScheduled(envWithFlakyPin).catch(() => {});
  assert.equal(removeCalls.length, callsBeforeIdle, "completed unpin must not be repeated");

  // With a warm index but cold media, the remaining song still plays and proves readiness.
  const { db, env, deployment, configuration } = f.application;
  const { contents, documentReads } = f.chain;
  const firstLyrics = firstPins.find(pin => pin.type === "application/json")!.uri.slice(7);
  assert.equal(contents.has(firstLyrics), false);
  const cached = await env.MEDIA.list({ prefix: "public-ipfs/v1/" });
  for (const { key } of cached.objects) await env.MEDIA.delete(key);
  const work: Promise<unknown>[] = [];
  env.LIVE_WAIT_UNTIL = task => { work.push(task); };
  const beforeHealth = documentReads.length;
  const health = await f.application.fetch("/health?firstSong=wait");
  delete env.LIVE_WAIT_UNTIL;
  await Promise.all(work);
  assert.equal(health.status, 200, await health.clone().text());
  const healthReads = documentReads.slice(beforeHealth);
  const result = await health.json() as { firstSong: string; firstSongCheck: string };
  assert.equal((await f.assertPublicSong(second)).post.manifest.postId, secondPostId);

  // Rebuild the index from the chain without the withdrawn manifest.
  const resetIndex = () => db.batch([
    db.prepare("DELETE FROM chain_scan_state WHERE contract_address=?").bind(deployment.posts.address),
    db.prepare("DELETE FROM public_post_revisions"),
  ]);
  const check = () => checkFirstSongPublic(db, configuration(), {
    client: f.chain.client,
    profile: publicPostsProfile(deployment),
    transport: communityIpfsTransport(deployment),
  });
  await resetIndex();
  const beforeScan = documentReads.length;
  assert.equal((await f.assertPublicSong(second)).post.manifest.postId, secondPostId);
  assert.ok(documentReads.slice(beforeScan).includes("/ipfs/" + firstManifestUri.slice(7)));
  assert.equal(await check(), "ready");
  assert.deepEqual(
    { check: result.firstSongCheck, readWithdrawnLyrics: healthReads.includes("/ipfs/" + firstLyrics) },
    { check: "ready", readWithdrawnLyrics: false },
  );
  assert.equal(result.firstSong, "ready");

  // A missing active manifest still makes the check unavailable, even alongside a withdrawal.
  const activeCid = secondManifestUri.slice(7);
  const manifest = contents.get(activeCid)!;
  contents.delete(activeCid);
  await resetIndex();
  assert.equal(await check(), "unavailable");
  contents.set(activeCid, manifest);
  await resetIndex();
  assert.equal(await check(), "ready");

  // Withdraw the second song; now the shared audio CID and second manifest are unpinned too.
  const withdrawSecond = await controller.write(`/api/operator/songs/${secondPostId}/withdraw`, "POST", "{}", {
    "content-type": "application/json",
  });
  assert.equal(withdrawSecond.status, 200, await withdrawSecond.clone().text());

  await communityScheduled(envWithFlakyPin).catch(() => {});
  assert.equal(f.chain.contents.has(secondManifestUri.slice(7)), false, "second song manifest must be unpinned");
  assert.equal(f.chain.contents.has(audioUri.slice(7)), false, "shared audio CID must be unpinned once no post uses it");
  assert.equal(await check(), "empty");
  await resetIndex();
  assert.equal(await check(), "empty", "withdrawn manifests are not pending public songs");
});

test("withdrawal hides a posted song immediately but keeps its files through catalog confirmation and retry", { timeout: 240_000 }, async (t) => {
  const f = await web2FirstSongFixture({ http: true, authorizationVersion: 2, localStorage: true });
  t.after(f.close);
  const owner = await f.login(), controller = await f.login("controller");
  const { db, env } = f.application;
  const listed = async () => {
    const response = await f.application.fetch("/api/feed");
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json() as { posts: { manifest: { postId: string } }[] }).posts.map(post => post.manifest.postId);
  };
  const stored = () => f.sentPins().filter(pin => f.chain.contents.has(pin.uri.slice(7))).length;
  const removals = () => f.pinJournal(pins => pins.prepare("SELECT count(*) AS n FROM video_pin_removals").get()!.n);
  let withdrawn = false;
  const song = await f.publish(owner, {
    async deliver(jobId, run) {
      if (withdrawn || (await loadJob(db, jobId)).phase !== "catalog_confirm") return run();
      const posts = await listed();
      assert.equal(posts.length, 1);
      assert.equal(stored(), 3);
      const pending: Promise<unknown>[] = [];
      env.LIVE_WAIT_UNTIL = work => { pending.push(work); };
      const response = await controller.write(`/api/operator/songs/${posts[0]}/withdraw`, "POST", "{}", {
        "content-type": "application/json",
      });
      delete env.LIVE_WAIT_UNTIL;
      assert.equal(response.status, 200, await response.clone().text());
      withdrawn = true;
      assert.ok(pending.length, "withdrawal scheduled immediate cleanup");
      await Promise.all(pending);
      assert.deepEqual(await listed(), []);
      assert.equal(removals(), 0, "even a pending removal would invalidate the active purchase in a copy");
      assert.equal(stored(), 3);

      // The next scheduled cleanup can run while confirmation awaits a retry.
      const transport = env.CATALOG_TRANSPORT;
      env.CATALOG_TRANSPORT = async () => { throw new Error("connection lost"); };
      await run().finally(() => { env.CATALOG_TRANSPORT = transport; });
      assert.equal((await loadJob(db, jobId)).phase, "uncertain");
      await communityScheduled(env).catch(error => t.diagnostic(String(error)));
      assert.equal(removals(), 0);
      assert.equal(stored(), 3);
    },
  });
  assert.ok(withdrawn);
  assert.equal(song.job.phase, "published");
  await communityScheduled(env).catch(error => t.diagnostic(String(error)));
  assert.equal(removals(), 3);
  assert.equal(stored(), 0);
  assert.deepEqual(await listed(), []);
});
