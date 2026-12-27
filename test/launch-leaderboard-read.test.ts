import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { zeroHash, type Address, type Hex } from "viem";
import type { Leaderboard } from "../apps/web/src/shell/leaderboard/projection.ts";
import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { launchLeaderboard } from "../services/launch-leaderboard.ts";
import { readSongLeaderboard, type SongLeaderboardHost } from "../services/launch-leaderboard-read.ts";

const id = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const wallet = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;
const monday = Date.parse("2026-12-21T17:00:00Z") / 1000;
const day = 86400;
const scope = { chainId: 6343, posts: wallet(20), communityId: id(21) };
const song = { ...scope, postId: id(22) };
const other = { ...song, postId: id(23) };
const view = {
  song, viewer: wallet(2), complete: true, evaluatedAt: monday + day,
  handles: new Map<string, string | null>([
    [wallet(1), "member-z"], [wallet(2), "member-a"], [wallet(3), null],
  ]),
  stillCurrent: async () => true,
};
const unavailable = { kind: "unavailable" };

function fixture(t: TestContext) {
  const db = openSqliteD1(":memory:");
  t.after(() => db.close());
  const host: SongLeaderboardHost = {
    db: db as unknown as D1Database,
    config: { ...scope, launchAt: monday, policies: new Map([[id(1), "study" as const]]) },
    snapshot: async postId => postId === song.postId ? view : null,
  };
  async function credit(ref: number, member: number, target = song, at: number | null = monday) {
    const source = {
      activity: "study", id: id(ref), learner: wallet(member), song: target, verified: true, version: 1,
    } as const;
    await launchLeaderboard(host.db, host.config, async () => at === null
      ? { ...source, outcome: "pending" }
      : { ...source, outcome: "qualified", policy: id(1), evidence: id(90), completedAt: at }
    ).reconcile(source);
  }
  return { host, credit };
}

test("the first listed rank one and the destination share one song's public order and current streak", async t => {
  const { host, credit } = fixture(t);
  await credit(10, 2);
  await credit(11, 1);
  await credit(12, 2, other, monday + day);
  await credit(13, 3);
  await credit(14, 3, song, monday + day);
  const board: Leaderboard = await readSongLeaderboard(song, host);
  assert.deepEqual(board, {
    kind: "ready",
    rows: [{ rank: 1, handle: "member-z", current: 1 }, { rank: 1, handle: "member-a", current: 1 }],
    viewer: { rank: 1, handle: "member-a", current: 1, best: 1, days: 1,
      week: [true, false, false, false, false, false, false] },
  });
  const later = await readSongLeaderboard(song, {
    ...host, snapshot: async () => ({ ...view, evaluatedAt: monday + 2 * day }),
  });
  assert.ok(later.kind === "ready");
  assert.deepEqual(later.rows.find(row => row.rank === 1), { rank: 1, handle: "member-z", current: 0 });
  assert.equal(later.viewer?.best, 1);
});

test("disabled, wrong installation, missing post and unreadable or replaced song cannot return a board", async t => {
  const { host, credit } = fixture(t);
  await credit(20, 1);
  assert.deepEqual(await readSongLeaderboard(song), unavailable);
  for (const change of [
    { chainId: 1 }, { posts: wallet(30) }, { communityId: id(31) },
    { postId: undefined }, { postId: zeroHash }, { postId: other.postId },
  ]) assert.deepEqual(await readSongLeaderboard({ ...song, ...change } as typeof song, host), unavailable);
  assert.deepEqual(await readSongLeaderboard(song, {
    ...host, config: { ...host.config, communityId: id(33) },
  }), unavailable);
  for (const resolved of [other, { ...song, communityId: id(32) }]) {
    assert.deepEqual(await readSongLeaderboard(song, {
      ...host, snapshot: async () => ({ ...view, song: resolved }),
    }), unavailable);
  }
});

test("lost coverage, pending attribution and host errors cannot promote a partial list", async t => {
  const { host, credit } = fixture(t);
  await credit(30, 1);
  await credit(31, 2);
  const read = (snapshot: SongLeaderboardHost["snapshot"]) => readSongLeaderboard(song, { ...host, snapshot });
  assert.deepEqual(await read(async () => ({ ...view, viewer: null })), { kind: "signed-out" });
  assert.deepEqual(await read(async () => { throw new Error("private failure"); }), unavailable);
  for (const change of [
    { complete: false }, { stillCurrent: async () => false },
    { handles: new Map([[wallet(2), "member-a"]]) },
    { handles: new Map(view.handles).set(wallet(1), "@" + wallet(1)) },
  ]) assert.deepEqual(await read(async () => ({ ...view, ...change })), unavailable);
  await credit(32, 1, song, null);
  assert.deepEqual(await readSongLeaderboard(song, host), unavailable);
  assert.deepEqual(await read(async () => ({
    ...view, handles: new Map([[wallet(1), null], [wallet(2), null]]),
  })), { kind: "ready", rows: [] });
});
