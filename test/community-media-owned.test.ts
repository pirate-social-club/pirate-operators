import test from "node:test";
import assert from "node:assert/strict";
import { actor, fixture } from "./community-media-fixture.ts";
import type { OwnerVideoPage } from "../packages/community-media/contracts.ts";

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
