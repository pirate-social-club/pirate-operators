// What the song page makes of "posted": the publication's receipt is confirmed
// and the community's list may not carry the song yet. The answers have the
// server's shape, through the same stand-in service as the composer's tests.
//
// Ways this can fail:
// - a song that is on the chain goes back to a spinner or turns into a failure;
// - a link is shown before the feed and the proof show the song;
// - a resume or a second post is offered or sent;
// - something else than exactly true counts, or an answer without the field
//   reads differently from before where "posted" was never seen;
// - a later answer without the field, as from an older server during a
//   deployment, takes "posted" back: a spinner or a failure returns, its
//   "resumable" is refused or offered, or the saved record loses the fact;
// - another job inherits it.
import assert from "node:assert/strict";
import test from "node:test";
import { captureCommunityOwner } from "../src/media/community-contracts.ts";
import { communityHttp } from "../src/media/community-http.ts";
import {
  CommunitySongController,
  type CommunitySongDraft,
} from "../src/media/community-song-controller.ts";
import { hostContext, mp3, service } from "../src/media/community-song.fixtures.ts";
import { songSaved } from "../src/media/reference/src/features/posts/song-submission/song-failure.ts";

const submissionId = "submission-1";
const posted = { status: "processing", submissionId, phase: "publish", reasonCode: "publication_posted" } as const;
const saved = { ...posted, reasonCode: "publication_outdated_posted" } as const;

/** Where the job can stand once the receipt is confirmed. */
const afterReceipt = [
  { phase: "catalog_confirm", errorCode: "catalog_pending" },
  { phase: "uncertain", errorCode: null },
  { phase: "uncertain", errorCode: "a_reason_of_a_later_server" },
  { phase: "a_phase_of_a_later_server", errorCode: null },
  { phase: "held", errorCode: null },
  { phase: "failed", errorCode: "publication_permission_renewed" },
  { phase: "published", errorCode: "catalog_pending" },
];

/** The page holding a song that it has just sent. `over` changes the answers
 * about the job, for what the stand-in does not send by itself. */
async function sent() {
  const server = service();
  const context = hostContext();
  let over: Record<string, unknown> = {};
  const unavailable = new Set<string>();
  const missing = new Set<string>();
  const transport: typeof fetch = async (url, init) => {
    if (unavailable.has(String(url))) return Response.json({}, { status: 503 });
    if (missing.has(String(url))) return Response.json({ error: "public_song_not_found" }, { status: 404 });
    const reply = await server.transport(url, init);
    if (!String(url).startsWith("/api/jobs/") || !reply.ok) return reply;
    return Response.json({ ...(await reply.json() as object), ...over });
  };
  const owner = captureCommunityOwner(() => context);
  let draft: CommunitySongDraft | null = null;
  const open = () => new CommunitySongController({
    owner,
    store: {
      exclusive: (work) => work(),
      load: async () => draft,
      save: async (next) => void (draft = next),
      remove: async () => void (draft = null),
    },
    http: communityHttp(owner, transport),
  });
  const controller = open();
  await controller.post({
    title: "Posted", lyrics: "Fixture lyrics", language: "en",
    file: mp3("master"), instrumental: mp3("instrumental"), vocals: mp3("vocals"),
  });
  server.state.inFeed = false;
  return {
    server, controller, open, unavailable, missing, writes: server.writes(), draft: () => draft,
    answers(next: { phase: string; errorCode: string | null }, more: Record<string, unknown> = {}) {
      server.state.phase = next.phase;
      server.state.errorCode = next.errorCode;
      over = more;
    },
  };
}

test("a posted song that is not listed reads as posted in every phase, with no resume and no second post", async () => {
  const page = await sent();
  page.server.state.posted = true;
  for (const state of afterReceipt) {
    page.answers(state);
    const view = await page.controller.observe();
    // No link: the view carries none before the feed shows the song.
    assert.deepEqual(view, posted, state.phase);
    assert.equal(songSaved(view!), true);
    await assert.rejects(page.controller.resume(), /cannot be resumed/);
    await assert.rejects(page.controller.edit(undefined), /already sent/);
    assert.deepEqual(await page.controller.post(), posted, state.phase);
  }
  page.answers({ phase: "uncertain", errorCode: null }, { resumable: false });
  assert.deepEqual(await page.controller.observe(), posted);
  assert.equal(page.server.writes(), page.writes);
  assert.equal(page.server.publishes(), 1);
  assert.ok(page.draft()?.jobId);
});

test("the link appears once the feed and the proof show the song", async () => {
  const page = await sent();
  page.server.state.posted = true;
  page.answers({ phase: "catalog_confirm", errorCode: "catalog_pending" });
  assert.deepEqual(await page.controller.observe(), posted);
  page.answers({ phase: "published", errorCode: null });
  assert.deepEqual(await page.controller.observe(), posted);
  page.server.state.inFeed = true;
  const { postId } = page.server.uploads[0]!;
  assert.deepEqual(await page.controller.observe(), {
    status: "published", submissionId, postId, postHref: `/#song-${postId}`,
  });
  const proof = `/api/public/posts/${postId}/proof`;
  page.missing.add(proof);
  assert.deepEqual(await page.controller.observe(), posted);
  page.missing.clear();
  page.unavailable.add(proof);
  await assert.rejects(page.controller.observe(), { status: 503 });
});

// Ways this can fail: the page waits for the job although the list has the song;
// a list that cannot be read ends or fails the song; a job that ended as failed
// gets a link; the finished copy cannot be closed.
test("the link appears as soon as the list has a posted song, before its job has ended", async () => {
  const page = await sent();
  page.server.state.posted = true;
  page.server.state.listsPosted = true;
  page.answers({ phase: "catalog_confirm", errorCode: "catalog_pending" });
  assert.deepEqual(await page.controller.observe(), posted);
  page.server.state.inFeed = true;
  const { postId } = page.server.uploads[0]!;
  const published = { status: "published", submissionId, postId, postHref: `/#song-${postId}` };
  assert.deepEqual(await page.controller.observe(), published);
  page.answers({ phase: "failed", errorCode: null });
  assert.deepEqual(await page.controller.observe(), posted);
  page.answers({ phase: "uncertain", errorCode: "catalog_pending" });
  assert.deepEqual(await page.controller.observe(), published);
  await page.controller.close();
  assert.equal(page.draft(), null);
  assert.equal(page.server.publishes(), 1);
});

test("without the field, or with anything but true in it, every answer reads as before", async () => {
  for (const state of afterReceipt) {
    const page = await sent();
    const read = async (more: Record<string, unknown>) => {
      page.answers(state, more);
      return page.controller.observe();
    };
    const before = await read({});
    assert.notDeepEqual(before, posted, state.phase);
    for (const value of [false, "true", 1, null])
      assert.deepEqual(await read({ posted: value }), before, `${state.phase} with ${JSON.stringify(value)}`);
  }
});

test("once seen, an answer without the field does not take posted back", async () => {
  const page = await sent();
  page.server.state.posted = true;
  page.answers({ phase: "catalog_confirm", errorCode: "catalog_pending" });
  assert.deepEqual(await page.controller.observe(), posted);
  // An older server leaves the field out.
  page.server.state.posted = false;
  for (const state of [
    { phase: "catalog_confirm", errorCode: "catalog_pending" },
    // The stand-in calls this one resumable, as that server would.
    { phase: "uncertain", errorCode: null },
    { phase: "failed", errorCode: "publication_permission_renewed" },
    { phase: "published", errorCode: null },
  ]) {
    page.answers(state);
    assert.deepEqual(await page.controller.observe(), posted, state.phase);
    assert.equal(page.draft()?.job?.posted, true, state.phase);
    await assert.rejects(page.controller.resume(), /cannot be resumed/);
  }
  assert.equal(page.server.writes(), page.writes);
  // The link still waits for the feed and the proof.
  page.server.state.inFeed = true;
  assert.equal((await page.controller.observe()).status, "published");
  // Another job starts without it.
  await page.controller.close();
  page.answers({ phase: "catalog_confirm", errorCode: "catalog_pending" });
  const next = await page.controller.post({
    title: "Next", lyrics: "Fixture lyrics", language: "en",
    file: mp3("master"), instrumental: mp3("instrumental"), vocals: mp3("vocals"),
  });
  assert.deepEqual(next, { status: "processing", submissionId: "submission-2", phase: "publish" });
  assert.equal(page.draft()?.job?.posted, undefined);
});

test("a song posted under an earlier setup keeps its own words", async () => {
  const page = await sent();
  page.server.state.posted = true;
  for (const phase of ["catalog_confirm", "published", "failed"]) {
    page.answers({ phase, errorCode: "publication_outdated_posted" });
    const view = await page.controller.observe();
    assert.deepEqual(view, saved, phase);
  }
});

test("a posted song can be left for another: only this browser's copy goes", async () => {
  for (const state of afterReceipt) {
    const page = await sent();
    page.server.state.posted = true;
    page.answers(state);
    // The page reads the job before it offers another post.
    await page.controller.observe();
    await page.controller.close();
    assert.equal(page.draft(), null, state.phase);
    assert.equal(page.server.writes(), page.writes);
  }
});

test("a listed song follows its journal through confirmation and waits at most 15 seconds for timing", async () => {
  const page = await sent();
  page.server.state.posted = page.server.state.inFeed = page.server.state.listsPosted = true;
  const publishedAt = 100_000;
  const report = (phase: string, elapsed: number, state: string) => {
    page.answers({ phase, errorCode: null }, {
      publishedAt, observedAt: publishedAt + elapsed,
      steps: [
        { key: "publishing", state: phase === "published" ? "done" : "current", startedAt: 80_000 },
        { key: "timing", state, startedAt: state === "todo" ? null : publishedAt },
      ],
    });
    return page.controller.source().refresh().then(view => {
      assert.ok(view);
      return view;
    });
  };
  const listed = await report("catalog_confirm", 0, "todo");
  assert.equal(listed.status, "processing");
  assert.equal(listed.postHref, `/#song-${page.server.uploads[0]!.postId}`);
  assert.equal((await report("published", 14_999, "current")).status, "processing");
  const late = await report("published", 15_000, "current");
  assert.ok(late.status === "published" && late.karaokePending);
  for (const state of ["done", "unavailable"]) {
    const finished = await report("published", 1_000, state);
    assert.ok(finished.status === "published" && !finished.karaokePending);
  }
  page.server.state.inFeed = false;
  assert.equal((await report("published", 59_999, "done")).status, "reconciling");
  assert.deepEqual(await report("published", 60_000, "done"), posted);
  assert.equal(page.server.writes(), page.writes);
});

const confirming = { phase: "catalog_confirm", errorCode: "catalog_pending" };
const publishing = [{ key: "publishing", state: "current", startedAt: 1 }];

test("receipt, feed and proof decide the song view before and after one minute", async (t) => {
  const page = await sent();
  const { postId } = page.server.uploads[0]!, postHref = `/#song-${postId}`;
  const linked = { status: "published", submissionId, postId, postHref };
  // Only a view that the receipt stands behind says "confirmed". It offers another post.
  const unconfirmed = { status: "processing", submissionId, phase: "publish", steps: publishing, observedAt: 159_999 };
  const watching = { ...unconfirmed, confirmed: true };
  const withLink = { ...watching, postHref };
  const checking = { status: "reconciling", submissionId, resumable: false, reasonCode: null, confirmed: true };
  const lost = [unconfirmed, { ...unconfirmed, observedAt: 161_000 }];
  const failedStep = [{ ...publishing[0], state: "failed" }];
  const failed = { status: "processing_failed", submissionId, reasonCode: "publication_configuration_outdated", retryable: false };
  const ended = [failed, failed];
  // Each pair gives the view just before the minute and after it.
  // Feed         Proof         Prior link   Confirming            Published           Block lost   Failed
  const table = [
    ["listed",    "good",       false,       [withLink, linked],   [linked, linked],   lost,        ended],
    ["listed",    "good",       true,        [withLink, linked],   [linked, linked],   lost,        ended],
    ["listed",    "missing",    false,       [watching, posted],   [checking, posted], lost,        ended],
    ["listed",    "missing",    true,        [watching, posted],   [checking, posted], lost,        ended],
    ["listed",    "unreadable", false,       [watching, posted],   [checking, posted], lost,        ended],
    ["listed",    "unreadable", true,        [withLink, linked],   [linked, linked],   lost,        ended],
    ["missing",   "good",       false,       [watching, posted],   [checking, posted], lost,        ended],
    ["missing",   "good",       true,        [watching, posted],   [checking, posted], lost,        ended],
    ["missing",   "unreadable", false,       [watching, posted],   [checking, posted], lost,        ended],
    ["missing",   "unreadable", true,        [watching, posted],   [checking, posted], lost,        ended],
    ["unreadable","good",       false,       [watching, posted],   [checking, posted], lost,        ended],
    ["unreadable","good",       true,        [withLink, linked],   [linked, linked],   lost,        ended],
    ["unreadable","unreadable", false,       [watching, posted],   [checking, posted], lost,        ended],
    ["unreadable","unreadable", true,        [withLink, linked],   [linked, linked],   lost,        ended],
  ] as const;
  page.server.state.posted = page.server.state.listsPosted = true;
  for (const [feed, proof, proved, ...views] of table) {
    for (const [column, phase] of ["catalog_confirm", "published", "publication", "failed"].entries()) {
      for (const [age, observedAt] of [159_999, 161_000].entries()) {
        await t.test(`${phase}, feed ${feed}, proof ${proof}, prior link ${proved}, ${observedAt - 100_000} ms`, async () => {
          const source = page.open().source();
          page.unavailable.clear();
          page.missing.clear();
          page.server.state.inFeed = proved;
          page.answers(confirming, { steps: publishing, postedAt: 100_000, observedAt: 159_999 });
          assert.deepEqual(await source.refresh(), proved ? withLink : watching);

          // A detailed reply without "posted" takes the receipt back, even if the feed still lists the song.
          const unposted = phase === "publication" || phase === "failed";
          page.answers({ phase, errorCode: phase === "failed" ? "publication_configuration_outdated" : null }, {
            observedAt,
            steps: phase === "published" ? [{ ...publishing[0], state: "done" }]
              : phase === "failed" ? failedStep : publishing,
            ...(unposted ? { posted: undefined } : { postedAt: 100_000 }),
            ...(phase === "published" ? { publishedAt: 155_000 } : {}),
          });
          page.server.state.inFeed = feed !== "missing";
          if (feed === "unreadable") page.unavailable.add("/api/feed");
          if (proof === "unreadable") page.unavailable.add(`/api/public/posts/${postId}/proof`);
          if (proof === "missing") page.missing.add(`/api/public/posts/${postId}/proof`);
          const expected = views[column][age];
          assert.deepEqual(await source.refresh(), expected);
          if (unposted) assert.equal(page.draft()?.job?.posted, undefined);
          if (feed === "missing" || proof === "missing") {
            // An outage after a withdrawal must not restore the old link.
            page.unavailable.add("/api/feed");
            assert.deepEqual(await source.refresh(), expected);
          }
        });
      }
    }
  }
  // Detailed answers without "posted" take the receipt back in every other phase too.
  page.unavailable.clear();
  page.missing.clear();
  page.server.state.inFeed = false;
  for (const [phase, errorCode, expectedStatus] of [
    ["catalog_confirm", "catalog_pending", "processing"],
    ["uncertain", null, "reconciling"],
    ["held", "moderation_held", "processing_failed"],
    ["published", null, "reconciling"],
  ] as const) {
    const controller = page.open();
    page.answers(confirming, { steps: publishing, postedAt: 100_000, observedAt: 159_999 });
    await controller.observe();
    assert.equal(page.draft()?.job?.posted, true);
    page.answers({ phase, errorCode }, { steps: publishing, posted: undefined, observedAt: 161_000 });
    const view = await controller.source().refresh();
    assert.equal(view?.status, expectedStatus, phase);
    assert.equal(songSaved(view!), false, phase);
    assert.equal(page.draft()?.job?.posted, undefined, phase);
  }
  // After a listed failure takes "posted" back, Edit song is allowed again.
  page.answers({ phase: "failed", errorCode: "publication_configuration_outdated" }, {
    steps: failedStep, posted: undefined, observedAt: 161_000,
  });
  assert.deepEqual(await page.open().source().refresh(), failed);
  await page.open().edit(undefined);
  assert.equal(page.draft()?.editing, true);
  assert.equal(page.server.writes(), page.writes);
});

test("only a proved link survives unanswered feed and proof reads during confirmation", async () => {
  const page = await sent();
  page.server.state.posted = page.server.state.inFeed = page.server.state.listsPosted = true;
  page.answers(confirming, { steps: publishing, postedAt: 100_000, observedAt: 101_000 });
  const { postId } = page.server.uploads[0]!, proof = `/api/public/posts/${postId}/proof`;
  const source = page.controller.source();
  const link = async () => {
    const view = await source.refresh();
    assert.ok(view?.status === "processing");
    return view.postHref;
  };
  page.unavailable.add(proof);
  assert.equal(await link(), undefined);
  page.unavailable.clear();
  assert.equal(await link(), `/#song-${postId}`);
  for (const path of [proof, "/api/feed"]) {
    page.unavailable.add(path);
    assert.equal(await link(), `/#song-${postId}`);
    page.unavailable.clear();
  }
  assert.equal(page.server.writes(), page.writes);
});

test("the receipt gives a way out after a minute across reload, unless the block was lost", async () => {
  const page = await sent();
  page.server.state.posted = true;
  const progress = { steps: publishing, postedAt: 100_000, observedAt: 159_999 };
  page.answers(confirming, progress);
  const first = await page.controller.source().refresh();
  assert.ok(first && !songSaved(first));
  page.answers(confirming, { ...progress, observedAt: 160_000 });
  assert.deepEqual(await page.open().source().refresh(), posted);
  page.server.state.inFeed = page.server.state.listsPosted = true;
  const reloaded = page.open();
  assert.equal((await reloaded.source().refresh())?.status, "published");
  page.server.state.posted = false;
  page.answers({ phase: "publication", errorCode: null }, { steps: publishing, observedAt: 200_000 });
  const lost = await reloaded.source().refresh();
  assert.ok(lost?.status === "processing" && !songSaved(lost));
  assert.equal(lost.postHref, undefined);
  assert.equal(lost.steps?.[0]?.state, "current");
  assert.equal(page.server.writes(), page.writes);
});
