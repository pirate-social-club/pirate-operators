import test from "node:test";
import assert from "node:assert/strict";
import { actor, fixture } from "./community-media-fixture.ts";
import { MediaError, sha256 } from "../packages/community-media/validation.ts";
import type { MediaStatus, OwnerVideoPage } from "../packages/community-media/contracts.ts";

/** Calls `seen` with the key before each object is stored. */
const watchPuts = (bucket: R2Bucket, seen: (key: string) => void) =>
  new Proxy(bucket, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (name === "put") seen(String(args[0]));
        return Reflect.apply(value, target, args);
      };
    },
  });
const publicVideo = { purpose: "public-feed", publicConsent: true } as const;
const other = { accountId: "learner-b" };
const remove = {
  method: "DELETE",
  headers: { origin: "https://community.example" },
};

test("owner videos require the active session and reject a stale browser account", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.http("/api/media", null))?.status, 401);
  const list = (account: string) =>
    f.http("/api/media", actor, { headers: { "x-media-account": account } });
  assert.equal((await list(other.accountId))?.status, 409);
  const response = await list(actor.accountId);
  assert.equal(response?.status, 200);
  assert.equal(response?.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response?.json(), {
    version: "pirate.community-media/1",
    items: [],
    cursor: null,
  });
  for (const query of [
    "accountId=other",
    "limit=0",
    "limit=51",
    "limit=1.5",
    "limit=1&limit=2",
    "cursor=bad",
    "cursor=",
    "cursor=" +
      encodeURIComponent(btoa(JSON.stringify({ id: "bad", readyAt: -1 }))),
  ])
    assert.equal((await f.http("/api/media?" + query))?.status, 400, query);
  f.deactivate();
  assert.equal((await list(actor.accountId))?.status, 403);
});

// A page left open for one account while another signed in elsewhere. It must not
// take "not found" for its own video, whichever request it sends.
test("a request for a video names its account, and another one signed in is told so", async (t) => {
  const f = await fixture(t);
  const { id } = await f.reserve(), path = "/api/media/" + id;
  const mine = { "x-media-account": actor.accountId };
  const origin = "https://community.example";
  for (const [at, method] of [[path, "GET"], [path, "DELETE"], [path + "/retry", "POST"], [path + "/upload", "PUT"]] as const) {
    const response = await f.http(at, other, { method, headers: { origin, ...mine } });
    assert.equal(response?.status, 409, method);
    assert.deepEqual(await response?.json(), { error: "media_account_changed" });
  }
  assert.equal((await f.http(path, other))?.status, 404);
  assert.equal((await f.http(path, null, { headers: mine }))?.status, 401);
  const own = await f.http(path, actor, { headers: mine });
  assert.equal(((await own?.json()) as { state: string }).state, "uploading");
});

// Start over in one tab, after the same video was finished in another.
test("starting over withdraws an unfinished upload, never a video the host has", async (t) => {
  const f = await fixture(t);
  f.allowPublic();
  const abandon = async (id: string) => {
    const response = await f.http(`/api/media/${id}?unless=held`, actor, remove);
    return [response?.status, ((await response?.json()) as { state?: string; error?: string })];
  };
  const unsent = await f.reserve({ requestId: "request_0003" });
  const [status, answer] = await abandon(unsent.id);
  assert.deepEqual([status, (answer as { state: string }).state], [200, "withdrawn"]);
  const queued = await f.reserve({ requestId: "request_0004" });
  await f.service.upload(queued.id, actor, f.source);
  const posted = await f.ready(publicVideo);
  const posting = await f.ready({ ...publicVideo, requestId: "request_0005" });
  await f.repository.save(posting, { state: "publishing" });
  for (const id of [queued.id, posted.id, posting.id]) {
    const before = await f.repository.get(id);
    assert.deepEqual(await abandon(id), [409, { error: "media_already_held" }]);
    assert.deepEqual(await f.repository.get(id), before);
  }
  // Taking a posted video down on purpose still works, as in Settings.
  assert.equal((await f.http("/api/media/" + posted.id, actor, remove))?.status, 200);
});

// The renderer or the song file can be away for a minute. That took all tries,
// and the page was left with Start over, which deletes the recording.
test("a good public recording can be tried again after every round the host spoils", async (t) => {
  const f = await fixture(t);
  f.allowPublic();
  const working = f.ports.processor!, puts: string[] = [];
  f.ports.bucket = watchPuts(f.ports.bucket, (key) => void puts.push(key));
  let failure = "media_song_audio_unavailable";
  f.ports.processor = { render: async () => { throw new MediaError(failure, 503); } };
  const { id } = await f.reserve(publicVideo);
  await f.service.upload(id, actor, f.source);
  for (failure of ["media_song_audio_unavailable", "media_render_timeout", "media_processing_failed"]) {
    for (let n = 0; n < 3; n++) {
      await f.service.process(id).catch(() => {});
      // What nobody can name waits for a press after each try.
      if (failure === "media_processing_failed") break;
    }
    const status = await f.service.status(id, actor);
    assert.deepEqual([status.state, status.canRetry, status.error], ["failed", true, failure]);
    assert.equal((await f.service.retry(id, actor)).state, "queued");
    assert.equal((await f.repository.get(id)).attempts, 0);
  }
  f.ports.processor = working;
  await f.service.process(id);
  assert.equal((await f.repository.get(id)).readyAt !== undefined, true);
  assert.equal(puts.filter((key) => key.includes("/source/")).length, 1, "The bytes went once");
});

test("a recording that is at fault itself still comes to an end", async (t) => {
  const f = await fixture(t);
  f.allowPublic();
  f.ports.processor = { render: async () => { throw new MediaError("media_video_invalid", 422); } };
  // It has the parts of a video, so only its author can say that it is none.
  const source = new TextEncoder().encode("....ftypisom....moov....");
  const { id } = await f.reserve({ ...publicVideo, bytes: source.length, recordingSha256: await sha256(source) });
  await f.service.upload(id, actor, source);
  for (let n = 1; n <= 3; n++) {
    await f.service.process(id);
    assert.equal((await f.service.status(id, actor)).canRetry, n < 3);
    if (n < 3) await f.service.retry(id, actor);
  }
  await assert.rejects(f.service.retry(id, actor), /media_retry_unavailable/);
});

test("a recording whose hour ends while the host stores it is not posted under the old reservation", async (t) => {
  const f = await fixture(t);
  f.allowPublic();
  const { id } = await f.reserve(publicVideo);
  const { uploadExpiresAt } = await f.repository.get(id);
  f.ports.bucket = watchPuts(f.ports.bucket, () => f.setNow(uploadExpiresAt));
  await assert.rejects(f.service.upload(id, actor, f.source), /media_upload_expired/);
  const status = await f.service.status(id, actor);
  assert.deepEqual([status.state, status.posted], ["expired", false]);
});

test("an expired video says when its recording never arrived", async (t) => {
  const f = await fixture(t);
  const read = async (id: string) => (await (await f.http("/api/media/" + id))?.json()) as MediaStatus;
  const unsent = await f.reserve(), sent = await f.ready({ requestId: "request_0002" });
  assert.equal((await read(unsent.id)).posted, undefined);
  f.setNow(f.now() + 3_600_000);
  assert.deepEqual([(await read(unsent.id)).state, (await read(unsent.id)).posted], ["expired", false]);
  assert.equal((await read(sent.id)).state, "ready");
  await f.service.recover();
  assert.deepEqual([(await read(unsent.id)).state, (await read(unsent.id)).posted], ["expired", false]);
  f.setNow(sent.expiresAt);
  assert.deepEqual([(await read(sent.id)).state, (await read(sent.id)).posted], ["expired", undefined]);
});

test("owner videos exclude private review and other members and survive a missing song", async (t) => {
  const f = await fixture(t);
  f.allowPublic();
  const posted = await f.ready(publicVideo);
  await f.reserve({ requestId: "private_0002" });
  await f.service.reserve(other, {
    ...f.intent,
    ...publicVideo,
    requestId: "foreign_0003",
  });
  const list = async () =>
    (await (await f.http("/api/media"))?.json()) as OwnerVideoPage;
  const item = {
    id: posted.id,
    title: "Fixture song",
    createdAt: f.now(),
    readyAt: f.now(),
    durationMs: 6000,
    state: "ready",
  };
  assert.deepEqual((await list()).items, [item]);
  f.changeSong();
  assert.deepEqual((await list()).items, [{ ...item, title: null }]);
  const path = "/api/media/" + posted.id;
  assert.equal((await f.http(path, other, remove))?.status, 404);
  assert.equal((await f.http(path, actor, remove))?.status, 200);
  assert.deepEqual((await list()).items, []);
  assert.equal((await f.http(path + "/playback", null))?.status, 410);
});

test("paging continues after withdrawal, including pending videos with no ready time", async (t) => {
  const f = await fixture(t);
  f.allowPublic();
  const first = await f.ready(publicVideo);
  const pending = await Promise.all(
    ["waiting_0002", "waiting_0003"].map((requestId) =>
      f.reserve({ ...publicVideo, requestId }),
    ),
  );
  const page = async (cursor?: string | null) =>
    (await (
      await f.http(
        "/api/media?limit=1" +
          (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
      )
    )?.json()) as OwnerVideoPage;
  let next = await page();
  assert.deepEqual(
    next.items.map((x) => x.id),
    [first.id],
  );
  assert.equal(
    (await f.http("/api/media/" + first.id, actor, remove))?.status,
    200,
  );
  for (const id of pending
    .map((x) => x.id)
    .sort()
    .reverse()) {
    assert.ok(next.cursor);
    next = await page(next.cursor);
    assert.deepEqual(next.items, [
      {
        id,
        title: "Fixture song",
        state: "uploading",
        readyAt: null,
        createdAt: f.now(),
        durationMs: null,
      },
    ]);
  }
});
