import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import type { MediaFeedItem, MediaRecord, MediaStatus } from "../packages/community-media/contracts.ts";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { videoPostingSteps } from "../services/posting-steps.ts";
import { droppedReason } from "../packages/community-media/validation.ts";
import { communityMediaApi } from "../services/community-media-api.ts";
import { actor, fixture } from "./community-media-fixture.ts";

// Use the web entry points under Node without importing the browser's DOM
// declarations into the Worker type check.
const web = (path: string) => import(new URL("../apps/web/" + path, import.meta.url).href);
const {
  MediaAttemptController, mediaMaySendAnew, mediaMayStartOver, mediaNeedsStartOver,
} = await web("src/media/media-attempt.ts");
const { mediaClient } = await web("src/media/client.ts");
const { memory, retained } = await web("test/media-source-repair2-helpers.ts");

async function recording(t: TestContext, loseReserve = false, postingSteps = false, owner = actor) {
  const initial = await fixture(t);
  initial.allowPublic();
  let site = initial, session = owner;
  const { communityId } = site.song;
  const { storage, value } = memory(await retained());
  await storage.remove();
  const input = {
    song: site.song, file: new File([site.source], "clip.mp4", { type: "video/mp4" }),
    rating: "general", publicConsent: true, startSample: 0, durationSamples: 288000,
  };
  const reservations = new Map<string, string>();
  const uploads = new Set<string>();
  const calls: string[] = [];
  // The external publication and its cost are simulated. Keep both outside
  // either site. Only a processed clip read back from the public feed counts.
  const authorId = hashJson({ accountId: owner.accountId });
  const posts = new Map<string, MediaFeedItem>();
  const charges: string[] = [];
  const postId = (mediaId: string) => hashJson({ schema: "pirate.video-id/1", communityId, mediaId });
  let loseReply = true;
  let queued: MediaRecord | undefined;
  const attempts = {
    writes: [] as string[], withdrawals: [] as string[], retries: [] as string[],
    processing: [] as string[], publications: [] as string[],
  };
  const processVideo = async (id: string) => {
    attempts.processing.push(id);
    await site.service.process(id);
  };
  const publish = async (id: string) => {
    await processVideo(id);
    const item = (await site.service.feed()).items.find(video => video.id === id);
    assert.ok(item);
    const key = postId(id);
    attempts.publications.push(key);
    if (!posts.has(key)) {
      posts.set(key, { ...item, postId: key, authorId });
      charges.push(key);
    }
  };
  let pauseQueue = false;
  type Refusal = "interrupt" | "other account" | "session_required" | "csrf_required" | "unreadable" | "media_account_changed" | "media_service_unavailable";
  let nextGuard: { method: string; outcome: Refusal } | undefined;
  let afterHeld: typeof initial | undefined;
  let external: "local" | "visible" | "unavailable" = "local";
  const wire = async (path: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    if (method !== "GET") attempts.writes.push(method + " " + path);
    const headers = new Headers(init.headers);
    headers.set("origin", "https://community.example");
    if (nextGuard && method === nextGuard.method) {
      const { outcome } = nextGuard;
      nextGuard = undefined;
      if (outcome === "interrupt") throw new TypeError("interrupted PUT");
      if (outcome === "unreadable") return new Response("{", {
        status: 401, headers: { "content-type": "application/json" },
      });
      const changed = outcome === "other account" || outcome === "media_account_changed";
      const origin = "https://community.example";
      const request = new Request(origin + path, { ...init, headers });
      assert.equal(request.headers.get("x-media-account"), owner.accountId);
      const response = await communityMediaApi(request, site.service, {
        // Simulate the mounted guard at the actor boundary.
        origin, actor: async (_, write) => {
          assert.equal(write, method !== "GET");
          if (changed) return { accountId: "other-account" };
          if (outcome === "media_service_unavailable") throw new CommunityError(outcome, 503);
          throw new CommunityError(outcome, outcome === "session_required" ? 401 : 403);
        },
      });
      assert.ok(response);
      assert.equal(response.status, changed ? 409 : outcome === "media_service_unavailable" ? 503 :
        outcome === "session_required" ? 401 : 403);
      assert.equal(request.bodyUsed, false);
      calls.push(method + " " + path + " " + response.status);
      return response;
    }
    const response = await site.http(path, session, { ...init, headers });
    assert.ok(response);
    calls.push(method + " " + path.split("?")[0] + " " + response.status);
    if (path.startsWith("/api/media/feed") && external !== "local") {
      // An independently retained public projection can outlive the site.
      const id = new URL(path, "https://community.example").searchParams.get("video");
      if (external === "unavailable" && id) return Response.json({ error: "media_service_unavailable" }, { status: 503 });
      if (external === "visible") {
        const items = [...posts.values()].filter(item => !id || item.id === id);
        return Response.json({ version: "pirate.community-media/1", items, cursor: null });
      }
    }
    // The offline processor has no publisher. Add the public progress
    // projection to the real status without changing the stored job.
    if (postingSteps && method === "GET" && response.ok && path === "/api/media/" + queued?.id) {
      const status = await response.json() as MediaStatus;
      const row = await site.repository.get(status.id);
      const progress = videoPostingSteps({ ...row, publicationConsent: VIDEO_CONSENT }, site.now());
      if (status.ready) for (const step of progress.steps ?? []) step.state = "done";
      return Response.json({ ...status, ...progress });
    }
    if (method === "GET") return response;
    assert.equal(headers.get("x-media-account"), owner.accountId);
    if (method === "DELETE" && response.status === 404) return response;
    if (method === "DELETE" && response.status === 409) {
      assert.deepEqual(await response.clone().json(), { error: "media_already_held" });
      if (afterHeld) site = afterHeld;
      return response;
    }
    assert.ok(response.ok, await response.clone().text());
    const { id } = await response.clone().json() as MediaStatus;
    const row = await site.repository.get(id);
    assert.equal(row.accountId, owner.accountId);
    assert.equal(row.communityId, communityId);
    assert.equal(row.recordingSha256, initial.hash);
    assert.equal(row.songKey, initial.song.songKey);
    if (method === "POST" && path === "/api/media") {
      reservations.set(id, row.requestId);
      if (loseReserve) {
        loseReserve = false;
        throw new TypeError("lost reservation reply");
      }
    } else if (method === "DELETE") {
      assert.equal(row.state, "withdrawn");
      attempts.withdrawals.push(id);
    } else if (method === "POST" && path === "/api/media/" + id + "/retry") {
      assert.equal(row.state, "queued");
      attempts.retries.push(id);
      queued = row;
    } else {
      assert.equal(method, "PUT");
      assert.equal(path, "/api/media/" + id + "/upload");
      assert.ok(row.sealedAt);
      assert.equal(row.state, "queued");
      assert.equal(row.requestId, reservations.get(id));
      queued ??= row;
      uploads.add(id);
      if (pauseQueue) return response;
      await publish(id);
      if (loseReply) {
        loseReply = false;
        throw new TypeError("lost upload reply after publication");
      }
    }
    return response;
  };
  const client = mediaClient(() => "fixture", wire);
  const { createCommunityVideoPorts } = await web("src/media/community-video-ports.ts");
  const { ports } = createCommunityVideoPorts({
    owner: { current: { owner: { ...owner, communityId, authorId } } }, storage, media: client,
  });
  const tab = (currentAuthor = ports.currentAuthor, transport = client) =>
    new MediaAttemptController({ storage, client: transport, communityId, currentAuthor, ...owner });
  const first = tab();
  if (loseReserve) await assert.rejects(first.begin(input), /lost reservation reply/);
  else await first.begin(input);
  const original = value();
  const id: string = original.status?.id ?? [...reservations.keys()][0]!;
  const request: string = original.intent.requestId;
  assert.equal(reservations.get(id), request);
  const counts = () => ({
    reservations: reservations.size, requests: new Set(reservations.values()).size,
    uploads: uploads.size, posts: posts.size, charges: charges.length,
  });
  const checkCopy = async () => {
    const saved = value();
    assert.equal(saved.accountId, owner.accountId);
    assert.equal(saved.communityId, communityId);
    assert.equal(saved.status.id, id);
    assert.deepEqual(saved.intent, original.intent);
    assert.deepEqual(new Uint8Array(await saved.file.arrayBuffer()), initial.source);
  };
  const lose = async () => {
    await assert.rejects(first.submit(), /lost upload reply after publication/);
    first.dispose();
    await checkCopy();
    assert.equal(value().pending, "upload");
    assert.equal(value().commandDispatched, true);
    assert.deepEqual(counts(), once);
    assert.equal(posts.get(postId(id))?.id, id);
    calls.length = 0;
  };
  return {
    initial, first, input, tab, id, request, client, value, counts, checkCopy, calls, lose, posts,
    storage, attempts,
    async retryWithLostReply() {
      const slow = mediaClient(() => "fixture", async (path: string, init: RequestInit) => {
        const response = await wire(path, init);
        if (!path.endsWith("/retry")) return response;
        // The handler has committed. Let the real client time out and read back.
        const signal = init.signal!;
        if (signal.aborted) throw signal.reason;
        return new Promise<Response>((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }, { timeoutMs: 250 });
      const sender = new MediaAttemptController({
        storage, client: slow, communityId, currentAuthor: ports.currentAuthor, ...owner,
      });
      assert.equal((await sender.openNew()).status.state, "failed");
      calls.length = 0;
      assert.equal((await sender.submit()).state, "queued");
      assert.deepEqual(calls, [
        "GET /api/media/" + id + " 200", "POST /api/media/" + id + "/retry 200",
        "GET /api/media/" + id + " 200",
      ]);
      assert.deepEqual(attempts.retries, [id]);
      sender.dispose();
      await publish(id);
    },
    wire,
    refuse(method: "POST" | "GET", outcome: Refusal) { nextGuard = { method, outcome }; },
    onPut(outcome: Refusal) { nextGuard = { method: "PUT", outcome }; },
    async failAfterAcknowledgement() {
      pauseQueue = true;
      assert.equal((await first.submit()).state, "queued");
      assert.equal(value().pending, null);
      if (postingSteps) {
        assert.equal((await first.refresh()).state, "queued");
        assert.equal(value().pending, null);
      }
      site.revokePublic();
      await processVideo(id);
      site.allowPublic();
      const failed = await site.service.status(id, owner);
      assert.equal(failed.error, "media_public_posting_not_permitted");
      assert.equal(failed.canRetry, true);
    },
    async rollBackQueue(permissionFailure = false, beforeProcessing?: () => Promise<void>) {
      assert.ok(queued?.sourceKey);
      assert.equal(queued.id, id);
      assert.ok(posts.has(postId(id)));
      // Simulate the publisher's source cleanup after public readback. Only
      // the database goes back in time. Keep the bucket and public outcome.
      const { bucket } = initial.ports;
      assert.ok(await bucket.get(queued.sourceKey));
      await bucket.delete(queued.sourceKey);
      assert.equal(await bucket.get(queued.sourceKey), null);
      await initial.db.prepare(
        "UPDATE community_media SET revision=?,state=?,expires_at=?,ready_at=0,body=? WHERE id=?",
      ).bind(queued.revision, queued.state, queued.expiresAt, JSON.stringify(queued), id).run();
      assert.deepEqual(await initial.repository.get(id), queued);
      await beforeProcessing?.();
      if (permissionFailure) initial.revokePublic();
      await processVideo(id);
      initial.allowPublic();
      const failed = await initial.service.status(id, owner);
      assert.equal(failed.state, "failed");
      assert.equal(failed.error, permissionFailure ? "media_public_posting_not_permitted" : "media_source_missing");
      if (permissionFailure) assert.equal(failed.canRetry, true);
    },
    signIn(as: typeof owner) { session = as; },
    use(copy: typeof initial) { site = copy; external = "local"; },
    restoreAfterHeld(copy: typeof initial) { afterHeld = copy; },
    async restore(copy: typeof initial, visibility: "visible" | "unavailable") {
      site = copy;
      external = visibility;
      assert.deepEqual((await site.service.feed()).items, []);
      const missing = await site.http("/api/media/" + id);
      assert.equal(missing?.status, 404);
      assert.deepEqual(await missing?.json(), { error: "media_not_found" });
      const feed = await client.feed();
      if (visibility === "visible") {
        const [item] = feed.items;
        assert.deepEqual([item.id, item.authorId, item.postId], [id, authorId, postId(id)]);
      } else {
        assert.deepEqual(feed.items, []);
        await assert.rejects(client.linked(id), (error: { status: number }) => error.status === 503);
      }
      calls.length = 0;
    },
  };
}

const once = { reservations: 1, requests: 1, uploads: 1, posts: 1, charges: 1 };
for (const visibility of ["visible", "unavailable"] as const) {
  test("lost video reply after site restore, original public result " + visibility, async (t) => {
    // An independent instance of the same empty fixture predates reservation.
    const copy = await fixture(t);
    copy.allowPublic();
    const f = await recording(t);
    assert.deepEqual(copy.song, f.initial.song);
    await f.lose();
    await f.restore(copy, visibility);
    const left = f.tab(), right = f.tab();
    const opened = await left.openNew();
    await right.openNew();
    await f.checkCopy();
    assert.deepEqual(f.counts(), once);
    assert.ok(f.calls.every(call => call.startsWith("GET ")));
    t.diagnostic(JSON.stringify({ visibility, load: f.counts(), state: opened.status.state,
      posted: opened.status.posted, pending: opened.pending, calls: f.calls.splice(0) }));
    const retry = async (page: typeof left) => {
      try {
        return (await page.submit())?.id;
      } catch (error) {
        return String(error);
      }
    };
    const firstReply = await retry(left);
    t.diagnostic(JSON.stringify({ visibility, firstPress: f.counts(), firstReply, calls: f.calls.splice(0) }));
    const secondReply = await retry(right);
    const after = f.counts();
    const saved = f.value();
    const feed = (await copy.service.feed()).items.map(item => item.id);
    t.diagnostic(JSON.stringify({ visibility, retry: after, calls: f.calls.splice(0),
      secondReply, originalRequest: saved?.intent.requestId === f.request,
      originalMedia: saved?.status?.id === f.id, restoredFeed: feed,
      public: [...f.posts.values()].map(({ id, authorId, postId }) => ({ id, authorId, postId })) }));
    left.dispose();
    right.dispose();
    const restarted = await f.tab().openNew();
    t.diagnostic(JSON.stringify({ visibility, restart: f.counts(), calls: f.calls,
      retained: !!restarted, stored: !!f.value() }));
    // A local 404 cannot settle a dispatched upload. Resolve the original
    // publication or keep the same recording for reconciliation.
    assert.deepEqual(after, once, "Retry must not duplicate a published recording");
    assert.deepEqual(f.counts(), once);
    if (visibility === "unavailable") await f.checkCopy();
    else assert.equal(firstReply, f.id, "Resolve the original post");
  });
}

test("a reservation that never received the file can be renewed once", async (t) => {
  const f = await recording(t);
  f.first.dispose();
  const row = await f.initial.repository.get(f.id);
  assert.equal(row.sealedAt, undefined);
  f.initial.setNow(row.uploadExpiresAt);
  const page = f.tab();
  assert.equal((await page.openNew()).status.posted, false);
  await f.checkCopy();
  assert.deepEqual(f.counts(), { ...once, uploads: 0, posts: 0, charges: 0 });
  await assert.rejects(page.submit(), /lost upload reply after publication/);
  assert.deepEqual(f.counts(), { ...once, reservations: 2, requests: 2 });
  assert.equal(await f.tab().openNew(), null);
  assert.equal(f.value(), null);
});

test("an expired posted video cannot be sent again as an unfinished upload", async (t) => {
  const f = await recording(t);
  await f.lose();
  f.initial.setNow((await f.initial.repository.get(f.id)).expiresAt);
  const page = f.tab();
  const saved = await page.openNew();
  assert.equal(saved.status.state, "expired");
  assert.equal(saved.status.posted, undefined);
  assert.ok(mediaNeedsStartOver(saved));
  await assert.rejects(page.submit(), /Start over/);
  await f.checkCopy();
  assert.deepEqual(f.counts(), once);
});

test("an intact site resolves a lost reply and allows an intentional new post of the same file", async (t) => {
  const f = await recording(t);
  await f.lose();
  const page = f.tab();
  assert.equal(await page.openNew(), null);
  assert.equal(f.value(), null);
  assert.deepEqual(f.counts(), once);
  assert.equal((await f.client.linked(f.id)).items[0].id, f.id);
  await page.begin(f.input);
  await page.submit();
  assert.deepEqual(f.counts(), { reservations: 2, requests: 2, uploads: 2, posts: 2, charges: 2 });
  assert.equal((await f.initial.service.feed()).items.length, 2);
});

test("only the original public video can settle a missing upload", async (t) => {
  const f = await recording(t);
  const copy = await fixture(t);
  await f.lose();
  await f.restore(copy, "visible");
  const [key, item] = [...f.posts][0]!;
  const page = f.tab();
  await page.openNew();
  const other = hashJson({ accountId: "other" });
  const elsewhere = hashJson({ schema: "pirate.video-id/1", communityId: "elsewhere", mediaId: f.id });
  for (const change of [
    { authorId: other }, { postId: elsewhere }, { postId: undefined },
    { authorId: undefined }, { songRevision: item.songRevision + 1 }, { id: crypto.randomUUID() },
  ]) {
    f.posts.set(key, { ...item, ...change });
    await assert.rejects(page.submit());
    await f.checkCopy();
    assert.equal(f.value().pending, "upload");
    assert.equal(f.value().commandDispatched, true);
    assert.deepEqual(f.counts(), once);
  }
  f.posts.set(key, item);
  const changed = f.tab(() => other);
  await changed.openNew();
  await assert.rejects(changed.submit());
  await f.checkCopy();
  const result = await page.submit();
  assert.equal(result.id, f.id);
  assert.equal(result.postId, key);
  assert.equal(f.value(), null);
  assert.ok(f.calls.every(call => call.startsWith("GET ")));
  assert.deepEqual(f.counts(), once);
});

test("a missing row also blocks linked readback and a legacy upload stays recoverable", async (t) => {
  const f = await recording(t);
  const copy = await fixture(t);
  await f.lose();
  await f.restore(copy, "unavailable");
  const linked = await copy.http("/api/media/feed?video=" + f.id, null);
  assert.equal(linked?.status, 404);
  const { commandDispatched: _unknown, ...legacy } = f.value();
  await f.storage.exclusive(() => f.storage.save(legacy));
  const page = f.tab();
  await page.openNew();
  await assert.rejects(page.submit());
  assert.equal(f.value().pending, "upload");
  assert.notEqual(f.value().commandDispatched, false);
  await f.checkCopy();
  assert.ok(f.calls.every(call => call.startsWith("GET ")));
  await f.restore(copy, "visible");
  assert.equal((await page.submit()).id, f.id);
  assert.equal(f.value(), null);
  assert.deepEqual(f.counts(), once);
});

test("a missing withdrawal cannot release an upload whose reply was lost", async (t) => {
  const f = await recording(t);
  const copy = await fixture(t);
  await f.lose();
  await f.restore(copy, "unavailable");
  const page = f.tab();
  await page.withdraw();
  assert.ok(f.calls.includes("DELETE /api/media/" + f.id + " 404"));
  await f.checkCopy();
  const next = f.tab();
  await next.openNew();
  await assert.rejects(next.submit());
  await assert.rejects(next.discard());
  await f.checkCopy();
  assert.equal(f.value().commandDispatched, true);
  assert.deepEqual(f.counts(), once);
});

test("a stale unsent tab cannot replace a post released by another tab after a restore", async (t) => {
  const f = await recording(t);
  const copy = await fixture(t);
  copy.allowPublic();
  const stale = f.tab();
  await stale.openNew();
  await f.lose();
  assert.equal(await f.tab().openNew(), null);
  await f.restore(copy, "unavailable");
  await assert.rejects(stale.submit());
  assert.equal(f.value(), null);
  assert.ok(f.calls.every(call => call.startsWith("GET ")));
  assert.deepEqual(f.counts(), once);
});

test("an acknowledged upload cannot be renewed just because its row disappeared", async (t) => {
  const f = await recording(t);
  const copy = await fixture(t);
  copy.allowPublic();
  await f.lose();
  const page = f.tab();
  assert.equal((await page.restore()).status.state, "ready");
  assert.equal(f.value().pending, null);
  await f.restore(copy, "unavailable");
  const next = f.tab();
  await next.openNew();
  await assert.rejects(next.submit());
  await f.checkCopy();
  assert.equal(f.value().status.state, "ready");
  assert.deepEqual(f.counts(), once);
});

test("a lost status after the host refuses withdrawal of a held file keeps the dispatch", async (t) => {
  const f = await recording(t);
  const copy = await fixture(t);
  copy.allowPublic();
  await f.lose();
  f.restoreAfterHeld(copy);
  await f.tab().withdraw();
  assert.ok(f.calls.includes("DELETE /api/media/" + f.id + " 409"));
  assert.ok(f.calls.includes("GET /api/media/" + f.id + " 404"));
  const next = f.tab();
  await next.openNew();
  await assert.rejects(next.submit());
  await f.checkCopy();
  assert.equal(f.value().commandDispatched, true);
  assert.deepEqual(f.counts(), once);
});

test("the reserving tab must recheck when another tab released its copy", async (t) => {
  const f = await recording(t);
  const copy = await fixture(t);
  copy.allowPublic();
  const other = f.tab();
  await other.openNew();
  await assert.rejects(other.submit(), /lost upload reply after publication/);
  assert.equal(await other.openNew(), null);
  await f.restore(copy, "unavailable");
  await assert.rejects(f.first.submit());
  assert.ok(f.calls.includes("GET /api/media/" + f.id + " 404"));
  assert.ok(f.calls.every(call => call.startsWith("GET ")));
  assert.equal(f.value(), null);
  assert.deepEqual(f.counts(), once);
});

async function syntheticExpiry(t: TestContext) {
  const f = await recording(t);
  const copy = await fixture(t);
  copy.allowPublic();
  await f.lose();
  await f.restore(copy, "unavailable");
  // The old client wrote the same fields for a missing row and a genuine
  // never-received expiry. Only the latter has an affirmative host answer.
  const saved = f.value();
  const { id, purpose, expiresAt } = saved.status;
  await f.storage.exclusive(() => f.storage.save({
    ...saved, pending: null, commandDispatched: false,
    status: { id, purpose, expiresAt, state: "expired", canRetry: false, posted: false },
  }));
  return f;
}

test("an older client's synthetic expiry cannot prove absence on a second 404", async (t) => {
  const f = await syntheticExpiry(t);
  const page = f.tab();
  await page.openNew();
  await assert.rejects(page.submit());
  await f.checkCopy();
  assert.ok(f.calls.every(call => call.startsWith("GET ")));
  assert.deepEqual(f.counts(), once);
});

test("Start over rechecks a synthetic expiry after the opening GET fails", async (t) => {
  const f = await syntheticExpiry(t);
  const before = structuredClone(f.attempts);
  const page = f.tab();
  const get = "GET /api/media/" + f.id;
  f.refuse("GET", "media_service_unavailable");
  await assert.rejects(page.openNew(), { status: 503, code: "media_service_unavailable" });
  assert.deepEqual(f.calls, [get + " 503"]);
  assert.equal(page.current.status.state, "expired");
  assert.equal(mediaMaySendAnew(page.current), false);
  assert.equal(mediaNeedsStartOver(page.current), false);
  assert.equal(mediaMayStartOver(page.current), false);
  await f.checkCopy();

  // A stale Start over must still check the shared copy under the lock.
  await assert.rejects(page.startOver());
  assert.deepEqual(f.calls, [get + " 503", get + " 404"]);
  assert.equal(f.value().missing, true);
  assert.equal(f.value().confirmedUnposted, undefined);
  assert.equal(f.value().pending, null);
  await f.checkCopy();
  page.dispose();
  const reopened = f.tab();
  assert.equal((await reopened.openNew()).missing, true);
  await assert.rejects(reopened.discard());
  await assert.rejects(f.tab().begin(f.input));
  await f.checkCopy();
  assert.deepEqual(f.attempts, before);
  assert.deepEqual(f.counts(), once);
});

test("a missing reservation with no upload dispatch can still be replaced on a press", async (t) => {
  const f = await recording(t);
  const copy = await fixture(t);
  copy.allowPublic();
  f.first.dispose();
  assert.equal(f.value().commandDispatched, false);
  assert.equal(f.value().pending, null);
  await f.restore(copy, "unavailable");
  const page = f.tab();
  await page.openNew();
  await f.checkCopy();
  assert.ok(f.calls.every(call => call.startsWith("GET ")));
  await assert.rejects(page.submit(), /lost upload reply after publication/);
  assert.deepEqual(f.counts(), { ...once, requests: 2, reservations: 2 });
});

test("a detached tab with no reservation ID cannot reserve on the timer or on a press", async (t) => {
  const f = await recording(t, true);
  const stale = f.first;
  assert.equal(stale.current.status, null);
  assert.equal(stale.current.pending, "reserve");
  const owner = f.tab();
  assert.equal((await owner.openNew()).status.id, f.id);
  await assert.rejects(owner.submit(), /lost upload reply after publication/);
  assert.equal(await owner.openNew(), null);
  assert.equal(f.value(), null);
  assert.deepEqual(f.counts(), once);
  const empty = await fixture(t);
  empty.allowPublic();
  await f.restore(empty, "unavailable");

  await timerAndPress(t, f, stale);
  assert.deepEqual(f.calls, []);
  assert.equal(f.value(), null);
  assert.equal(stale.current.status, null);
  assert.equal(stale.current.intent.requestId, f.request);
  assert.equal(stale.current.file, f.input.file);
});

type Recording = Awaited<ReturnType<typeof recording>>;
async function timerAndPress(t: TestContext, f: Recording, stale: Recording["first"]) {
  const { createActor, waitFor } = createRequire(new URL("../apps/web/package.json", import.meta.url))("xstate");
  const { createVideoComposerMachine } = await web(
    "src/media/reference/src/features/posts/video-submission/video-composer-machine.ts",
  );
  let ticks = 0, presses = 0;
  const machine = createActor(createVideoComposerMachine({
    restore: async () => ({ record: stale.current ?? f.value(), released: false, resume: false }),
    shouldRefresh: () => {
      const record = stale.current ?? f.value();
      return !!record.pending && !record.missing;
    },
    async refresh() { ticks++; await stale.refresh(); return false; },
    async publish() { presses++; await stale.submit(); return { posted: false }; },
  }, true));
  t.after(() => { machine.stop(); });
  machine.start();
  const retained = (state: { value: string }) => state.value === "retained";
  await waitFor(machine, (state: { value: string }) => ticks === 1 && retained(state), { timeout: 10_000 });
  t.diagnostic(JSON.stringify({ timer: f.counts(), calls: [...f.calls] }));
  machine.send({ type: "PUBLISH" });
  await waitFor(machine, (state: { value: string }) => presses === 1 && retained(state), { timeout: 5_000 });
  t.diagnostic(JSON.stringify({ press: f.counts(), calls: f.calls }));
  assert.deepEqual(f.counts(), once);
  machine.stop();
}

for (const state of ["uploading", "receiving", "expired"] as const)
  for (const missing of [false, true])
    test(`lost upload restored to ${state}, prior 404 ${missing}`, async (t) => {
      const f = await recording(t);
      const copy = await fixture(t);
      copy.allowPublic();
      const row = await f.initial.repository.get(f.id);
      await copy.repository.reserve(row);
      if (state === "receiving")
        await copy.repository.takePlace(row, { state, claim: crypto.randomUUID(), leaseUntil: copy.now() + 60_000 }, copy.now());
      if (state === "expired") copy.setNow(row.uploadExpiresAt);
      await f.lose();
      if (missing) {
        await f.restore(await fixture(t), "unavailable");
        await f.tab().openNew();
        assert.equal(f.value().missing, true);
      }
      f.use(copy);
      assert.equal((await f.client.status(f.id, actor.accountId)).state, state);
      const page = f.tab();
      await page.openNew();
      t.diagnostic(JSON.stringify({ load: f.counts(), calls: [...f.calls] }));
      assert.ok(f.calls.every(call => call.startsWith("GET ")), "Loading must not resend the bytes");
      // An earlier snapshot can first be seen before the deadline, and
      // still be there, now expired, after a restart and account change.
      copy.setNow(row.uploadExpiresAt);
      const expired = await copy.service.status(f.id, actor);
      assert.equal(expired.state, "expired");
      assert.equal(expired.posted, false);
      page.dispose();
      const next = f.tab();
      f.signIn({ accountId: "other-account" });
      await assert.rejects(next.submit(), { code: "media_account_changed" });
      assert.equal(f.value().authenticationHold, true);
      f.signIn(actor);
      const reply = await next.submit().catch((error: unknown) => String(error));
      t.diagnostic(JSON.stringify({ retry: f.counts(), reply, calls: f.calls }));
      assert.deepEqual(f.counts(), once);
      assert.ok(f.calls.every(call => call.startsWith("GET ")));
      assert.equal(typeof reply, "string");
      assert.equal(f.value().pending, "upload");
      assert.equal(f.value().commandDispatched, true);
      assert.equal(f.value().missing, true);
      await f.checkCopy();
      const fresh = f.tab();
      await assert.rejects(fresh.begin(f.input));
      await f.checkCopy();
      assert.deepEqual(f.counts(), once);
      // Later the original site can confirm the post. Only a deliberate
      // new submission may now send the same file again.
      f.use(f.initial);
      assert.equal(await fresh.openNew(), null);
      await fresh.begin(f.input);
      await fresh.submit();
      assert.deepEqual(f.counts(), { requests: 2, reservations: 2, uploads: 2, posts: 2, charges: 2 });
    });

for (const retained of ["detached", "acknowledged", "legacy pending"] as const)
  test(`a restored open reservation cannot restart a ${retained} upload`, async (t) => {
    const f = await recording(t);
    const copy = await fixture(t);
    copy.allowPublic();
    await copy.repository.reserve(await f.initial.repository.get(f.id));
    const page = f.tab();
    await page.openNew();
    await f.lose();
    if (retained === "detached") assert.equal(await f.tab().openNew(), null);
    if (retained === "acknowledged") assert.equal((await f.tab().restore()).status.state, "ready");
    if (retained === "legacy pending") {
      const { commandDispatched: _unknown, authorId: _author, ...legacy } = f.value();
      await f.storage.exclusive(() => f.storage.save(legacy));
    }
    f.use(copy);
    const retry = await page.submit().catch((error: unknown) => String(error));
    t.diagnostic(JSON.stringify({ retained, retry, calls: f.calls, counts: f.counts() }));
    assert.ok(f.calls.every(call => call.startsWith("GET ")), "A press must not resend the bytes");
    assert.deepEqual(f.counts(), once);
    if (retained === "detached") assert.equal(f.value(), null);
    else await f.checkCopy();
  });

for (const missing of [false, true])
  test(`a restored queue loses its source after publication, prior 404 ${missing}`, async (t) => {
    const f = await recording(t);
    await f.lose();
    await f.rollBackQueue();
    const page = f.tab();
    if (missing) {
      await f.restore(await fixture(t), "unavailable");
      await page.openNew();
      assert.equal(f.value().missing, true);
      f.use(f.initial);
      await page.refresh();
    } else {
      // The timer wakes with the pending copy before the next open.
      await timerAndPress(t, f, page);
    }
    page.dispose();
    const next = f.tab();
    await next.openNew();
    await next.refresh();
    const reply = await next.submit().catch((error: unknown) => String(error));
    t.diagnostic(JSON.stringify({ missing, reply, calls: f.calls, counts: f.counts() }));
    assert.deepEqual(f.counts(), once);
    assert.equal(typeof reply, "string");
    assert.ok(f.calls.some(call => call.startsWith("GET /api/media/feed ")));
    await assert.rejects(next.startOver());
    await assert.rejects(next.discard());
    await assert.rejects(f.tab().begin(f.input));
    assert.ok(f.calls.every(call => call.startsWith("GET ")));
    assert.equal(f.value().missing, true);
    assert.equal(f.value().pending, "upload");
    assert.equal(f.value().commandDispatched, true);
    await f.checkCopy();
    assert.deepEqual(f.counts(), once);
  });

for (const expired of [false, true])
  for (const read of [false, true])
    test(`first PUT refused before body, expired ${expired}, status read ${read}`, async (t) => {
      const f = await recording(t);
      assert.equal(f.value().authorId, hashJson({ accountId: actor.accountId }));
      f.onPut("other account");
      await assert.rejects(f.first.submit(), { status: 409, code: "media_account_changed" });
      assert.ok(f.calls.includes("PUT /api/media/" + f.id + "/upload 409"));
      assert.equal(f.value().authenticationHold, true);
      const row = await f.initial.repository.get(f.id);
      assert.equal(row.state, "uploading");
      assert.equal(row.sealedAt, undefined);
      f.first.dispose();
      f.calls.length = 0;
      if (expired) f.initial.setNow(row.uploadExpiresAt);
      const back = f.tab();
      await back.openNew();
      if (read) {
        await back.restore();
        await back.refresh();
      }
      await f.checkCopy();
      assert.ok(f.calls.every(call => call.startsWith("GET ")));
      assert.deepEqual(f.counts(), { ...once, uploads: 0, posts: 0, charges: 0 });
      const reply = await back.submit().catch((error: unknown) => String(error));
      t.diagnostic(JSON.stringify({ expired, read, reply, calls: f.calls, counts: f.counts() }));
      assert.deepEqual(f.counts(), expired ? { ...once, requests: 2, reservations: 2 } : once);
      assert.match(String(reply), /lost upload reply after publication/);
      assert.equal(f.calls.filter(call => call.startsWith("PUT ")).length, 1);
      if (!expired) await f.checkCopy();
      assert.equal(await f.tab().openNew(), null);
      assert.equal(f.value(), null);
    });

test("an interrupted member PUT is checked without sending again even after expiry", async (t) => {
  const f = await recording(t);
  f.onPut("interrupt");
  await assert.rejects(f.first.submit(), /interrupted PUT/);
  f.calls.length = 0;
  await f.first.stop();
  const page = f.tab();
  await page.openNew();
  await assert.rejects(page.submit());
  f.initial.setNow((await f.initial.repository.get(f.id)).uploadExpiresAt);
  await page.refresh();
  await assert.rejects(page.submit());
  assert.ok(f.calls.includes("GET /api/media/" + f.id + " 200"));
  assert.ok(f.calls.some(call => call.startsWith("GET /api/media/feed ")));
  assert.ok(f.calls.every(call => call.startsWith("GET ")));
  assert.deepEqual(f.counts(), { ...once, uploads: 0, posts: 0, charges: 0 });
  await f.checkCopy();
});

test("a refused replay cannot clear an earlier lost upload reply", async (t) => {
  const f = await recording(t);
  const copy = await fixture(t);
  copy.allowPublic();
  const row = await f.initial.repository.get(f.id);
  await copy.repository.reserve(row);
  await f.lose();
  f.use(copy);
  // Only the older client without an author port allows an explicit same-ID replay.
  const { authorId: _author, ...legacy } = f.value();
  await f.storage.exclusive(() => f.storage.save(legacy));
  const older = new MediaAttemptController({
    storage: f.storage, client: f.client, communityId: copy.song.communityId, ...actor,
  });
  f.onPut("other account");
  await assert.rejects(older.submit(), { status: 409, code: "media_account_changed" });
  assert.equal(f.value().commandDispatched, true);
  f.calls.length = 0;
  copy.setNow(row.uploadExpiresAt);
  const page = f.tab();
  await page.openNew();
  await assert.rejects(page.submit());
  await f.checkCopy();
  assert.ok(f.calls.every(call => call.startsWith("GET ")));
  assert.deepEqual(f.counts(), once);
});

for (const permission of [false, true])
  test(`stale Start over before either tab sees the queue failure, permission ${permission}`, async (t) => {
    const f = await recording(t, true);
    assert.equal(f.first.current.pending, "reserve");
    assert.equal(f.first.current.status, null);
    const sender = f.tab();
    await sender.openNew();
    await assert.rejects(sender.submit(), /lost upload reply after publication/);
    sender.dispose();
    await f.rollBackQueue(permission);
    const before = structuredClone(f.attempts);
    const result = await f.first.startOver().then(() => "released", String);
    t.diagnostic(JSON.stringify({ result, attempts: f.attempts, counts: f.counts() }));
    assert.deepEqual(f.attempts, before);
    assert.notEqual(result, "released");
    assert.equal(f.value().missing, true);
    assert.equal(f.value().pending, "upload");
    assert.equal(f.value().commandDispatched, true);
    await assert.rejects(f.tab().begin(f.input));
    await assert.rejects(f.first.discard());
    await f.checkCopy();
    assert.deepEqual(f.attempts, before);
    assert.deepEqual(f.counts(), once);
  });

test("stale Start over leaves a different request untouched", async (t) => {
  const f = await recording(t, true);
  const other = f.tab();
  await other.openNew();
  await other.startOver();
  assert.deepEqual(f.attempts.withdrawals, [f.id]);
  await other.begin(f.input);
  const saved = f.value();
  assert.notEqual(saved.intent.requestId, f.request);
  const before = structuredClone(f.attempts);
  await f.first.startOver();
  assert.equal(f.first.current, null);
  assert.deepEqual(f.value(), saved);
  assert.deepEqual(f.attempts, before);
});

for (const command of ["upload", "withdraw"] as const)
  test(`a missing ${command} stays unresolved after a restored job fails before reading its source`, async (t) => {
    const f = await recording(t);
    await f.lose();
    await f.restore(await fixture(t), "unavailable");
    if (command === "withdraw") await f.tab().withdraw();
    else await f.tab().openNew();
    assert.equal(f.value().missing, true);
    assert.equal(f.value().pending, command);
    f.use(f.initial);
    await f.rollBackQueue(true);
    const before = structuredClone(f.attempts);
    const page = f.tab();
    await page.openNew();
    await page.refresh();
    const reply = await f.tab().submit().catch(String);
    t.diagnostic(JSON.stringify({ reply, calls: f.calls, attempts: f.attempts, counts: f.counts() }));
    assert.deepEqual(f.attempts, before);
    assert.equal(typeof reply, "string");
    await assert.rejects(page.startOver());
    await assert.rejects(page.discard());
    assert.equal(f.value().missing, true);
    assert.equal(f.value().pending, command);
    await f.checkCopy();
    assert.deepEqual(f.attempts, before);
    assert.deepEqual(f.counts(), once);
  });

for (const action of ["retry", "stale Start over"])
  test(`lost upload followed by a queued poll, reload and permission failure, ${action}`, async (t) => {
    const f = await recording(t, true, true);
    const sender = f.tab();
    await sender.openNew();
    await assert.rejects(sender.submit(), /lost upload reply after publication/);
    const ready = await f.initial.repository.get(f.id);
    assert.equal(ready.state, "ready");
    const before = structuredClone(f.attempts);
    const page = f.tab();
    f.calls.length = 0;
    await f.rollBackQueue(true, async () => {
      const status: MediaStatus = await sender.refresh();
      assert.equal(status.state, "queued");
      assert.deepEqual(status.steps?.map(step => step.key), ["converting", "saving", "publishing"]);
      sender.dispose();
      assert.equal((await page.openNew()).status.state, "queued");
      await f.checkCopy();
      assert.deepEqual(f.attempts, before);
    });
    before.processing.push(f.id); // Only the restored worker itself may run.
    f.calls.length = 0;
    await page.refresh();
    assert.deepEqual(f.calls, ["GET /api/media/" + f.id + " 200"]);
    assert.equal(f.first.current.pending, "reserve");
    assert.equal(f.first.current.status, null);
    const press = action === "retry" ? page.submit() : f.first.startOver();
    const result = await press.then(() => "accepted", String);
    t.diagnostic(JSON.stringify({ action, result, calls: f.calls, attempts: f.attempts, counts: f.counts() }));
    assert.deepEqual(f.attempts, before);
    assert.notEqual(result, "accepted");
    assert.equal(f.value().pending, "upload");
    assert.equal(f.value().commandDispatched, true);
    assert.equal(f.value().missing, true);
    await assert.rejects(f.tab().begin(f.input));
    await assert.rejects(page.discard());
    await f.checkCopy();
    // Restore the matching ready row, without processing or posting again.
    await f.initial.repository.save(await f.initial.repository.get(f.id), { ...ready, error: undefined });
    const settled = await page.refresh();
    assert.equal(settled.ready.id, f.id);
    assert.equal(f.value().pending, null);
    assert.equal(f.value().commandDispatched, false);
    assert.equal(f.value().missing, undefined);
    assert.equal(await f.tab().openNew(), null);
    assert.equal(f.value(), null);
    assert.deepEqual(f.attempts, before);
    assert.ok(f.calls.every(call => call.startsWith("GET ")));
    assert.equal(f.initial.sends(), 1);
    assert.deepEqual(f.counts(), once);
  });

for (const path of ["retry timeout", "first read at expiry"])
  for (const first of ["retry", "stale Start over"])
    test(`queued video after ${path}, ${first} first`, async (t) => {
      const retry = path === "retry timeout";
      const f = await recording(t, !retry, true);
      const stale = f.first;
      if (retry) {
        await f.failAfterAcknowledgement();
        assert.equal((await stale.refresh()).state, "failed");
        await f.retryWithLostReply();
      } else {
        const sender = f.tab();
        await sender.openNew();
        await assert.rejects(sender.submit(), /lost upload reply after publication/);
        sender.dispose();
      }
      const dispatched = f.value();
      const ready = await f.initial.repository.get(f.id);
      assert.equal(ready.state, "ready");
      const now = f.initial.now();
      const page = f.tab();
      await f.rollBackQueue(true, async () => {
        assert.equal((await page.openNew()).status.state, "queued");
        await f.checkCopy();
      });
      assert.equal(stale.current.status?.state, retry ? "failed" : undefined);
      const queued = f.value();
      if (!retry) {
        f.initial.setNow((await f.initial.repository.get(f.id)).expiresAt);
        const expired = await f.initial.service.status(f.id, actor);
        assert.equal(expired.state, "expired");
        assert.equal(expired.error, "media_public_posting_not_permitted");
        assert.equal(expired.posted, undefined);
      }
      const before = structuredClone(f.attempts);
      const sends = retry ? 2 : 1;
      assert.deepEqual(before.writes, [
        "POST /api/media", ...(!retry ? ["POST /api/media"] : []),
        "PUT /api/media/" + f.id + "/upload", ...(retry ? ["POST /api/media/" + f.id + "/retry"] : []),
      ]);
      assert.deepEqual(before.retries, retry ? [f.id] : []);
      assert.deepEqual(before.withdrawals, []);
      assert.equal(before.processing.length, sends + 1);
      assert.equal(before.publications.length, 1);
      assert.equal(f.initial.sends(), sends);
      assert.deepEqual(f.counts(), once);
      f.calls.length = 0;
      // At expiry even the stale press can be the first read since queuing.
      if (retry) {
        await page.refresh();
        assert.deepEqual(f.calls, ["GET /api/media/" + f.id + " 200"]);
      }
      const action = first === "retry" ? page.submit() : stale.startOver();
      const result = await action.then(() => "accepted", String);
      t.diagnostic(JSON.stringify({ path, first, result, queued: queued.pending,
        retained: !!f.value(), calls: f.calls, attempts: f.attempts, sends: f.initial.sends(), counts: f.counts() }));
      const check = async () => {
        assert.deepEqual(f.attempts, before);
        assert.equal(f.initial.sends(), sends);
        assert.deepEqual(f.counts(), once);
        assert.ok(f.calls.every(call => call.startsWith("GET ")));
        assert.ok(f.value(), "Keep the unanswered recording");
        await f.checkCopy();
        assert.equal(f.value().pending, retry ? "retry" : "upload");
        assert.equal(f.value().commandDispatched, true);
      };
      await check();
      assert.notEqual(result, "accepted");
      assert.equal(dispatched.pending, retry ? "retry" : "upload");
      assert.equal(dispatched.commandDispatched, true);
      assert.equal(queued.pending, retry ? "retry" : "upload");
      assert.equal(queued.commandDispatched, true);
      page.dispose();
      const reload = f.tab();
      await reload.openNew();
      await check();
      await assert.rejects(first === "retry" ? stale.startOver() : reload.submit());
      await assert.rejects(reload.discard());
      await check();
      // Return the fixture clock and the matching receipt together.
      f.initial.setNow(now);
      await f.initial.repository.save(await f.initial.repository.get(f.id), { ...ready, error: undefined });
      assert.equal((await reload.refresh()).ready.id, f.id);
      assert.equal(f.value().pending, null);
      assert.equal(f.value().commandDispatched, false);
      assert.equal(await f.tab().openNew(), null);
      assert.equal(f.value(), null);
      assert.deepEqual(f.attempts, before);
      assert.equal(f.initial.sends(), sends);
      assert.deepEqual(f.counts(), once);
    });

test("an acknowledged queue failure without earlier uncertainty can be retried once", async (t) => {
  const f = await recording(t, false, true);
  await f.failAfterAcknowledgement();
  const page = f.tab();
  assert.equal((await page.openNew()).status.state, "failed");
  await page.refresh();
  assert.deepEqual(f.attempts.retries, []);
  assert.equal((await page.submit()).state, "queued");
  assert.deepEqual(f.attempts.retries, [f.id]);
  assert.equal(f.value().pending, null);
  assert.equal(f.value().commandDispatched, false);
  assert.deepEqual(f.attempts.withdrawals, []);
  assert.equal(f.initial.sends(), 2);
  await f.checkCopy();
});

for (const history of ["open failure", "saved expiry", "saved expiry then 404"])
  test(`Start over keeps the last recording after first recovery at expiry, ${history}`, async (t) => {
    const f = await recording(t);
    await f.failAfterAcknowledgement();
    const { ports, repository, service } = f.initial;
    const page = f.tab();
    const opened = await page.openNew();
    assert.equal(opened.status.state, "failed");
    assert.equal(opened.status.canRetry, true);
    assert.equal(opened.pending, null);
    const row = await repository.get(f.id);
    assert.ok(row.sourceKey && await ports.bucket.get(row.sourceKey));
    const before = structuredClone(f.attempts);
    f.initial.setNow(row.expiresAt);
    // A GET can already return expiry while the sweep is about to erase the source.
    assert.equal((await service.status(f.id, actor)).sourceMissing, true);
    await service.recover();
    const expired = await repository.get(f.id);
    assert.equal(expired.state, "expired");
    assert.equal(expired.filesDropped, true);
    assert.equal(expired.sourceKey, undefined);
    assert.equal(expired.erasePending, false);
    assert.equal(expired.attempts, row.attempts);
    assert.equal(await ports.bucket.get(row.sourceKey), null);
    if (history !== "open failure") {
      // Earlier recovery left neither a drop marker nor a warning in the saved answer.
      await repository.save(expired, { filesDropped: undefined, failedAt: undefined });
      const status = { ...opened.status, state: "expired", canRetry: false };
      await f.storage.exclusive(() => f.storage.save({ ...opened, status }));
    }
    const status = await service.status(f.id, actor);
    assert.equal(status.state, "expired");
    assert.equal(status.error, "media_public_posting_not_permitted");
    assert.equal(status.sourceMissing, true);
    assert.equal(status.canRetry, false);
    assert.equal(status.posted, undefined);
    const missing = history === "saved expiry then 404";
    if (missing) f.use(await fixture(t));
    f.calls.length = 0;
    await assert.rejects(page.startOver());
    assert.deepEqual(f.calls, ["GET /api/media/" + f.id + (missing ? " 404" : " 200")]);
    assert.equal(f.value().missing, true);
    assert.equal(f.value().pending, null);
    await f.checkCopy();
    const reopened = f.tab();
    assert.equal((await reopened.openNew()).missing, true);
    await assert.rejects(reopened.discard());
    await assert.rejects(f.tab().begin(f.input));
    await f.checkCopy();
    assert.deepEqual(f.attempts, before);
    assert.equal(f.initial.sends(), 1);
    assert.deepEqual(f.counts(), { ...once, posts: 0, charges: 0 });
  });

for (const timing of ["before Start over", "after the status read"])
  test(`Start over on an open failure keeps the last copy when cleanup runs ${timing}`, async (t) => {
    const f = await recording(t);
    await f.failAfterAcknowledgement();
    const { ports, repository, service } = f.initial;
    const row = await repository.get(f.id);
    assert.ok(row.sourceKey && await ports.bucket.get(row.sourceKey));
    const evict = async () => {
      Object.assign(ports, { diskRoom: async () => 0 });
      await service.dropFailedFiles();
    };
    let sweepAfterRead = false;
    const page = f.tab(undefined, mediaClient(() => "fixture", async (path: string, init: RequestInit) => {
      const response = await f.wire(path, init);
      if (sweepAfterRead && (init.method ?? "GET") === "GET") {
        sweepAfterRead = false;
        await evict();
      }
      return response;
    }));
    const opened = await page.openNew();
    assert.equal(opened.status.state, "failed");
    assert.equal(opened.status.canRetry, true);
    assert.equal(opened.pending, null);
    if (timing === "before Start over") await evict();
    else sweepAfterRead = true;
    f.calls.length = 0;
    await assert.rejects(page.startOver());
    const read = "GET /api/media/" + f.id + " 200";
    assert.deepEqual(f.calls, timing === "before Start over" ? [read] :
      [read, "DELETE /api/media/" + f.id + " 409", read]);
    const dropped = await repository.get(f.id);
    assert.equal(dropped.state, "failed");
    assert.equal(dropped.error, row.error);
    assert.equal(dropped.attempts, row.attempts);
    assert.equal(dropped.filesDropped, true);
    assert.equal(dropped.sourceKey, undefined);
    assert.equal(await ports.bucket.get(row.sourceKey), null);
    assert.equal(f.value().pending, null);
    assert.equal(f.value().missing, true);
    await assert.rejects(page.discard());
    await assert.rejects(f.tab().begin(f.input));
    await f.checkCopy();
    assert.deepEqual(f.attempts.withdrawals, []);
    assert.deepEqual(f.attempts.retries, []);
    assert.equal(f.initial.sends(), 1);
    assert.deepEqual(f.counts(), { ...once, posts: 0, charges: 0 });
    // The author can still explicitly remove the failed entry.
    assert.equal((await f.client.withdraw(f.id, undefined, actor.accountId)).state, "withdrawn");
    await f.checkCopy();
  });

for (const cleanup of ["retention", "disk pressure", "legacy deletion"])
  test(`routine source cleanup keeps the uncertain recording when a different video is chosen, ${cleanup}`, async (t) => {
    const f = await recording(t);
    await f.failAfterAcknowledgement();
    const { repository, service, ports } = f.initial;
    const row = await repository.get(f.id);
    assert.ok(row.sourceKey && await ports.bucket.get(row.sourceKey));
    if (cleanup === "legacy deletion") {
      // Resume an older sweep that already replaced the failure reason.
      await repository.save(row, { filesDropped: true, error: droppedReason(row) });
    } else if (cleanup === "disk pressure") {
      Object.assign(ports, { diskRoom: async () => 0 });
    } else {
      f.initial.setNow(f.initial.now() + 7 * 86_400_000);
    }
    await service.dropFailedFiles();
    assert.equal(await ports.bucket.get(row.sourceKey), null);
    const dropped = await repository.get(f.id);
    assert.equal(dropped.filesDropped, true);
    assert.equal(dropped.sourceKey, undefined);
    assert.equal(dropped.attempts, row.attempts);
    const status = await service.status(f.id, actor);
    assert.equal(status.state, "failed");
    assert.equal(status.canRetry, false);
    assert.equal(status.posted, undefined);
    if (cleanup === "legacy deletion") {
      assert.equal(status.error, "media_source_missing");
    } else {
      assert.equal(dropped.error, "media_public_posting_not_permitted");
      assert.equal(status.error, dropped.error);
      assert.equal(status.sourceMissing, true);
    }
    const before = structuredClone(f.attempts);
    const page = f.tab();
    const saved = await page.openNew();
    assert.equal(saved.missing, true);
    assert.equal(mediaNeedsStartOver(saved), false);
    await assert.rejects(page.submit());
    await assert.rejects(page.startOver());
    await assert.rejects(page.discard());
    const file = new File(["unrelated video"], "another.mp4", { type: "video/mp4" });
    await assert.rejects(f.tab().begin({ ...f.input, file }));
    await f.checkCopy();
    assert.deepEqual(f.attempts, before);
    assert.equal(f.posts.size, 0);
  });

for (const [status, code] of [[401, "session_required"], [403, "csrf_required"]] as const) {
  for (const expired of [false, true])
    test(`first PUT refused with ${code}, original account must press again, expired ${expired}`, async (t) => {
      const f = await recording(t);
      f.onPut(code);
      await assert.rejects(f.first.submit(), { status, code });
      assert.equal(f.value().authenticationHold, true);
      f.first.dispose();
      const row = await f.initial.repository.get(f.id);
      assert.equal(row.sealedAt, undefined);
      if (expired) f.initial.setNow(row.uploadExpiresAt);
      const before = structuredClone(f.attempts);
      const page = f.tab();
      f.signIn({ accountId: "other-account" });
      await page.openNew();
      await assert.rejects(page.submit(), { code: "media_account_changed" });
      f.signIn(actor);
      await page.restore();
      await page.refresh();
      await f.checkCopy();
      assert.deepEqual(f.attempts, before);
      const reply = await page.submit().catch(String);
      t.diagnostic(JSON.stringify({ reply, attempts: f.attempts, counts: f.counts() }));
      assert.match(String(reply), /lost upload reply after publication/);
      assert.deepEqual(f.counts(), expired ? { ...once, requests: 2, reservations: 2 } : once);
      assert.equal(f.attempts.writes.filter(write => write.startsWith("PUT ")).length, 2);
      assert.equal(f.attempts.publications.length, 1);
      assert.equal(await f.tab().openNew(), null);
    });

  test(`a later ${code} cannot erase an unanswered PUT`, async (t) => {
    const f = await recording(t);
    const copy = await fixture(t);
    copy.allowPublic();
    await copy.repository.reserve(await f.initial.repository.get(f.id));
    await f.lose();
    f.use(copy);
    const { authorId: _author, ...legacy } = f.value();
    await f.storage.exclusive(() => f.storage.save(legacy));
    const older = new MediaAttemptController({
      storage: f.storage, client: f.client, communityId: copy.song.communityId, ...actor,
    });
    f.onPut(code);
    await assert.rejects(older.submit(), { status, code });
    assert.equal(f.value().commandDispatched, true);
    const before = structuredClone(f.attempts);
    await assert.rejects(f.tab().submit());
    await f.checkCopy();
    assert.deepEqual(f.attempts, before);
    assert.deepEqual(f.counts(), once);
  });
}

test("an unreadable first 401 cannot prove the upload never arrived", async (t) => {
  const f = await recording(t);
  f.onPut("unreadable");
  await assert.rejects(f.first.submit(), { status: 401, code: "media_authentication_required" });
  const before = structuredClone(f.attempts);
  const page = f.tab();
  await page.restore();
  await assert.rejects(page.submit());
  assert.deepEqual(f.attempts, before);
  assert.equal(f.value().commandDispatched, true);
  await f.checkCopy();
});

// Start at a failed job with an acknowledged upload. Exercise the actual named
// action adapter on retry and readback. The entrance and tab session are local.
async function retryFixture(t: TestContext, named: boolean) {
  const owner = { accountId: crypto.randomUUID() };
  const f = await recording(t, false, true, owner);
  await f.failAfterAcknowledgement();
  f.first.dispose();
  const { postFromPage } = await web("src/live/member-actions.ts");
  if (named) {
    assert.equal(Object.hasOwn(globalThis, "window"), false);
    const guard = (send: typeof fetch, url: string, init: RequestInit) => send(url, init);
    Object.defineProperty(globalThis, "window", { configurable: true, value: { pirateAddressGuard: guard } });
    t.after(() => { Reflect.deleteProperty(globalThis, "window"); });
  }
  let session = { marker: "old", token: "a".repeat(64), until: Date.now() + 60000 };
  let lose: "session_required" | "csrf_required" | "timeout" | undefined;
  let fallback = false;
  const stall = (signal: AbortSignal) => new Promise<Response>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const client = mediaClient(() => session.marker, async (path: string, init: RequestInit) => {
    if (path.startsWith("/api/media/feed")) return f.wire(path, init);
    const send = async (url: string, options: RequestInit) => {
      const headers = new Headers(options.headers);
      assert.equal(headers.get("x-media-account"), owner.accountId);
      if (named) {
        assert.equal(url, "https://community.example/api/named/actions/" + path.slice(5));
        assert.equal(headers.get("authorization"), "Bearer " + session.token);
        assert.equal(headers.has("x-csrf-token"), false);
        assert.equal(options.credentials, "omit");
      } else if (options.method === "POST") {
        assert.equal(headers.get("x-csrf-token"), session.marker);
      }
      if (fallback && lose) {
        assert.equal(options.method ?? "GET", "GET");
        assert.equal(path, "/api/media/" + f.id);
        fallback = false;
        if (lose === "timeout") return stall(options.signal!);
        f.refuse("GET", lose);
      }
      const response = await f.wire(path, options);
      if (lose && path.endsWith("/retry")) {
        fallback = true;
        return stall(options.signal!);
      }
      return response;
    };
    return named ? postFromPage("https://community.example", path, init, send, session, () => session)
      : send(path, init);
  }, { timeoutMs: 250 });
  const page = () => f.tab(undefined, client);
  const sender = page();
  assert.equal((await sender.openNew()).status.state, "failed");
  f.calls.length = 0;
  return {
    ...f, sender,
    loseReply(outcome: NonNullable<typeof lose>) { lose = outcome; },
    async reconnect() {
      sender.dispose();
      session = { marker: "fresh", token: "b".repeat(64), until: Date.now() + 60000 };
      const before = structuredClone(f.attempts);
      const next = page();
      await next.openNew();
      await next.restore();
      await next.refresh();
      await f.checkCopy();
      assert.deepEqual(f.attempts, before);
      return next;
    },
  };
}

for (const named of [false, true]) {
  const route = named ? "named" : "ordinary";
  for (const [status, code] of [[401, "session_required"], [403, "csrf_required"], [409, "media_account_changed"]] as const)
    test(`${route} first retry refused with ${code} allows a deliberate action after sign-in`, async (t) => {
      const f = await retryFixture(t, named);
      f.refuse("POST", code);
      await assert.rejects(f.sender.submit(), { status, code });
      assert.deepEqual(f.calls, ["GET /api/media/" + f.id + " 200", "POST /api/media/" + f.id + "/retry " + status]);
      assert.equal(f.value().authenticationHold, true);
      await f.checkCopy();
      const page = await f.reconnect();
      assert.equal(f.initial.sends(), 1);
      assert.deepEqual(f.attempts.retries, []);
      assert.equal(f.attempts.writes.length, 3);
      const startOver = status === 409;
      const result = await (startOver ? page.startOver() : page.submit()).catch(String);
      t.diagnostic(JSON.stringify({ route, code, startOver, result: result?.state ?? result, calls: f.calls }));
      if (startOver) {
        assert.equal(result, undefined);
        assert.equal(f.value(), null);
        assert.deepEqual(f.attempts.withdrawals, [f.id]);
        assert.equal(f.initial.sends(), 1);
      } else {
        assert.equal(result.state, "queued", String(result));
        assert.deepEqual(f.attempts.retries, [f.id]);
        assert.equal(f.initial.sends(), 2);
        assert.equal(f.value().pending, null);
        assert.equal(f.value().commandDispatched, false);
        await f.checkCopy();
      }
      assert.equal(f.attempts.writes.length, 4);
    });

  for (const outcome of ["session_required", "csrf_required", "timeout", "unreadable"] as const)
    test(`${route} unanswered retry stays held after ${outcome} on ${outcome === "unreadable" ? "POST" : "fallback GET"}`, async (t) => {
      const f = await retryFixture(t, named);
      if (outcome === "unreadable") f.refuse("POST", outcome);
      else f.loseReply(outcome);
      await assert.rejects(f.sender.submit(), outcome === "timeout" ? { name: "TimeoutError" }
        : { code: outcome === "unreadable" ? "media_authentication_required" : outcome });
      if (outcome !== "unreadable") {
        assert.deepEqual(f.attempts.retries, [f.id]);
        f.initial.revokePublic();
        await f.initial.service.process(f.id);
        f.initial.allowPublic();
        assert.equal((await f.initial.repository.get(f.id)).state, "failed");
      }
      const before = structuredClone(f.attempts);
      const page = await f.reconnect();
      await assert.rejects(page.submit());
      await assert.rejects(page.startOver());
      await assert.rejects(page.discard());
      assert.equal(f.value().pending, "retry");
      assert.equal(f.value().commandDispatched, true);
      assert.deepEqual(f.attempts, before);
      await f.checkCopy();
    });
}
