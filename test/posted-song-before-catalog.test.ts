// A posted song whose catalogue entry is still open, over the real login,
// upload, queue and public routes. Provider and chain are the fixture's.
//
// Ways this can fail:
// - the feed waits for the catalogue although the chain has confirmed the post;
// - the feed lists the song and its audio, cover or proof address refuses it;
// - its author's page leaves it out, or keeps it after the feed has let it go;
// - Karaoke, Study or Dance can already build on it;
// - it stays in the feed after its job was ended, or after the configuration
//   moved on so that no worker can finish the entry;
// - the link of an ended song asks to try again for ever, or the link of a song
//   that can still be finished says that it is gone;
// - a kept feed answer hides the song, or outlives its removal;
// - finishing the entry posts it twice or shows it twice.
//
// That nothing shows before the receipt is in posted-before-listed.test.ts: this
// fixture's chain never grows, so a feed read before the post would move the
// song index past the block that is to hold it.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { catalogObligation } from "../packages/community/catalog-outbox.ts";
import { loadJob } from "../packages/community/publication-store.ts";
import { publicSongs } from "../services/community-public.ts";
import { createPublicResults, publicSongFeed } from "../services/public-song-feed.ts";
import { reservationFixture } from "./recognition-reservation-fixture.ts";
import { drive, submit } from "./recognition-reservation-helpers.ts";

test("a posted song shows and plays while its catalogue entry is open, and nothing is built on it", { timeout: 240_000 }, async (t) => {
  const f = await reservationFixture();
  t.after(() => f.dispose());
  const { app, jobId, intent } = await submit(f),
    { community: { db }, posts, configuration } = app.f,
    reads = app.ports.publicReads!,
    authorId = (await db.prepare("SELECT author_id FROM media_submissions WHERE post_id=?")
      .bind(intent.postId).first<string>("author_id"))!,
    refreshes: Promise<unknown>[] = [];
  // The author's page reads profiles, whose tables this fixture leaves out.
  const profiles = await readFile(new URL("../apps/community-wizard/infra/migrations/0019_community_profiles.sql", import.meta.url), "utf8");
  await db.batch(profiles.replace(/--[^\n]*/g, "").split(";").map((sql) => sql.trim()).filter(Boolean).map((sql) => db.prepare(sql)));
  // The answer a site keeps between readers, beside the route that keeps none.
  const kept = {
    store: createPublicResults(), communityId: configuration.communityId, db, reads,
    configuration: async () => configuration,
    background: (refresh: Promise<unknown>) => { refreshes.push(refresh); },
  };
  const listed = async () => {
    await Promise.all(refreshes.splice(0));
    const response = await app.call("/api/feed");
    assert.equal(response.status, 200, await response.clone().text());
    const ids = ((await response.json()) as { posts: { manifest: { postId: string } }[] }).posts.map((post) => post.manifest.postId);
    assert.deepEqual((await publicSongFeed(kept)).posts.map((post) => post.manifest.postId), ids);
    const page = await app.call(`/api/public/authors/${authorId}/activity`);
    assert.equal(page.status, 200, await page.clone().text());
    assert.deepEqual(((await page.json()) as { items: { manifest: { postId: string } }[] }).items.map((post) => post.manifest.postId), ids, "the author's page shows what the feed shows");
    return ids;
  };
  const status = async (resource: string) =>
    (await app.call(`/api/public/posts/${intent.postId}${resource && `/${resource}`}`)).status;
  const feedSong = async (postId: string) => {
    const response = await app.call("/api/feed");
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as {
      posts: { manifest: { postId: string }; practice?: { study?: false; lyricRevision?: number } }[];
    };
    return body.posts.find((post) => post.manifest.postId === postId);
  };
  const builtOn = () => publicSongs(db, configuration, reads);

  // Up to the signed post, which is sent and not mined yet.
  for (let round = 0; round < 40 && !posts.broadcasts(); round++) {
    await f.recoverShared();
    for (let n = 0; n < 6 && f.wakes.length; n++) await f.deliverShared();
    await app.deliver(jobId);
  }
  assert.equal(posts.broadcasts(), 1);
  for (let round = 0; round < 6 && (await loadJob(db, jobId)).phase !== "catalog_confirm"; round++) {
    posts.mine();
    await app.deliver(jobId);
  }
  assert.equal((await loadJob(db, jobId)).phase, "catalog_confirm");

  const shown = async () => {
    assert.deepEqual(await listed(), [intent.postId]);
    // The default fixture lyrics repeat one line: fewer than four Study lines.
    const short = await feedSong(intent.postId);
    assert.equal(short?.practice?.study, false);
    assert.equal(short?.practice?.lyricRevision, undefined);
    // The song by its link, its sound and its proof.
    assert.deepEqual([await status(""), await status("audio"), await status("proof")], [200, 200, 200]);
    assert.deepEqual(await builtOn(), []);
    await assert.rejects(publicSongs(db, configuration, reads, intent.postId), /catalog_pending/);
  };
  await shown();

  // The catalogue's answer is lost: the job waits, and the song stays.
  f.flags.loseCommitAck = true;
  await app.deliver(jobId);
  const waiting = await loadJob(db, jobId);
  assert.equal(waiting.phase, "uncertain");
  assert.notEqual((await catalogObligation(db, jobId)).state, "complete");
  await shown();

  // Under a later configuration no worker can finish it.
  const next = { ...configuration, configurationRevision: configuration.configurationRevision + 1 },
    later = { ...reads, configurationHistory: async () => [configuration, next] };
  assert.equal((await publicSongs(db, configuration, reads, undefined, undefined, "posted")).length, 1);
  assert.deepEqual(await publicSongs(db, next, later, undefined, undefined, "posted"), []);
  await assert.rejects(publicSongs(db, next, later, intent.postId, undefined, "posted"), /catalog_pending/);

  // Ended for good: it leaves at once, also from the kept answer, and its link
  // says gone, as for a withdrawn song.
  const phase = (value: string) =>
    db.prepare("UPDATE publication_jobs SET phase=? WHERE job_id=?").bind(value, jobId).run();
  await phase("failed");
  assert.deepEqual(await listed(), []);
  assert.deepEqual([await status(""), await status("audio"), await status("proof")], [404, 404, 404]);
  await phase("uncertain");
  await shown();

  assert.equal((await drive(f, jobId)).phase, "published");
  assert.deepEqual(await listed(), [intent.postId]);
  assert.equal((await builtOn()).length, 1);
  assert.equal(posts.broadcasts(), 1);
  assert.equal(f.counts.uploads, 1);
  const settledShort = await feedSong(intent.postId);
  assert.equal(settledShort?.practice?.study, false);
  assert.equal(settledShort?.practice?.lyricRevision, undefined);
});

test("a song with four distinct lyric lines offers Study while catalog_confirm is open, costs zero chain calls while waiting, and gains lyricRevision once published", { timeout: 240_000 }, async (t) => {
  const f = await reservationFixture();
  t.after(() => f.dispose());
  const { app, jobId, intent } = await submit(
      f,
      0,
      "master",
      false,
      "[Verse]\nFirst harbor line\nSecond harbor line\nThird harbor line\nFourth harbor line",
    ),
    { community: { db }, posts, configuration } = app.f,
    reads = app.ports.publicReads!;
  let chainCalls = 0;
  const countedReads = {
    ...reads,
    client: new Proxy(reads.client, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          chainCalls++;
          return value.apply(target, args);
        };
      },
    }),
  };
  const feedSong = async () => {
    const response = await app.call("/api/feed");
    assert.equal(response.status, 200, await response.clone().text());
    const body = (await response.json()) as {
      posts: { manifest: { postId: string }; practice?: { study?: false; lyricRevision?: number } }[];
    };
    return body.posts.find((post) => post.manifest.postId === intent.postId);
  };
  for (let round = 0; round < 40 && !posts.broadcasts(); round++) {
    await f.recoverShared();
    for (let n = 0; n < 6 && f.wakes.length; n++) await f.deliverShared();
    await app.deliver(jobId);
  }
  assert.equal(posts.broadcasts(), 1);
  for (let round = 0; round < 6 && (await loadJob(db, jobId)).phase !== "catalog_confirm"; round++) {
    posts.mine();
    await app.deliver(jobId);
  }
  assert.equal((await loadJob(db, jobId)).phase, "catalog_confirm");
  const pendingFour = await feedSong();
  assert.equal(pendingFour?.practice?.study, undefined);
  assert.equal(pendingFour?.practice?.lyricRevision, undefined);
  chainCalls = 0;
  await assert.rejects(
    publicSongs(db, configuration, countedReads, intent.postId),
    /catalog_pending/,
  );
  assert.equal(chainCalls, 0, "waiting on catalog_confirm must cost no chain call");
  assert.equal((await drive(f, jobId)).phase, "published");
  assert.equal(
    (await publicSongs(db, configuration, countedReads, intent.postId)).length,
    1,
  );
  const readyFour = await feedSong();
  assert.equal(readyFour?.practice?.study, undefined);
  assert.equal(readyFour?.practice?.lyricRevision, 1);
});
